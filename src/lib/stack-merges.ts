// Merging a GitHub-native stack the way Graphite's dialog does, with its "Always rebase branches before merge" and "Ignore
// optional CI status checks during merge process", in the background service worker (entrypoints/background.ts), so it
// carries on when the PR's tab closes. GitHub rebases a stack in one request (`pr.rebaseStack`) and merges it in another
// (`pr.merge`, enqueue_stack DIRECT_MERGE from the PR at its top), but waits for nothing short of auto-merge: here,
// CarbonLayer waits. The same runner merges a stack, or a PR alone, when it is ready ("Merge when ready", a stack merge
// `whenReady`) wherever GitHub will not turn its own auto-merge on (mergeWhenReady): it waits as long as it takes,
// through whatever its author can still fix; a PR off the trunk, of a stack GitHub does not know (Graphite's comment, or
// the branches) or of a native stack without the PRs below it, it merges alone once GitHub has moved it onto the trunk
// (`oneAtATime`), each PR its own merge, so the PRs below it merge first. GitHub's stack merge takes a stack that is
// only behind its base as it is, so CarbonLayer rebases one only where GitHub says it must be rebased, or, with the
// dialog's tick, behind its base too (otherwise it would force-push every branch and run the checks again for nothing).
// A stack merge lives in storage.local (STACK_MERGES), so a restarted worker or browser carries on with it, and moves a
// step at a time (advanceStackMerge), asking GitHub through a github.com tab's content script.

import { z } from 'zod/mini';
import { mergeMethodSchema, repoRefSchema, type StackReadiness } from './model';
import { mergeCommit, type MergeMethod, type RpcMethod, type RpcMethods } from './rpc';

/** Where the stack merges are kept in storage.local: those under way, and those that stopped until they are dismissed. */
export const STACK_MERGES = 'stackMerges';

/**
 * GitHub's refusals that say it is not ready yet, in its words, matched on their stable part whatever the case: a passing
 * state of the PR or its stack, with nothing for the reader to change, so the same request goes again a moment later
 * (isGitHubNotReadyYet). Any other refusal is GitHub's answer. The sources, and the refusals left out because none says
 * what they mean, are in docs/research/github-web-mutations.md (item 4, "Refusals").
 */
export const NOT_READY_YET = {
  /**
   * "Another stack operation is in progress. Please try again.": GitHub finishing another operation on the stack
   * (VERIFIED for a stack's auto-merge on offstreetparking/core, 2026-11-25; for its merge UNVERIFIED).
   */
  stackBusy: /another stack operation is in progress/i,
  /**
   * "Base branch was modified. Review and try the merge again.": the base moved between GitHub making the merge commit and
   * merging it (GitHub's answer on cli/cli#8092, for GraphQL's mergePullRequest; from `page_data/merge` UNVERIFIED). Only
   * the base moved, so the PR's own commits are those the reader saw, which `pr.merge` checks before each send.
   */
  baseMoved: /base branch was modified/i,
};

/**
 * The stack merge one step on, from what GitHub says now: started, it looks at the stack and rebases it first where
 * GitHub says it must be rebased, or, when asked to, where it is behind its base; then it waits until nothing stands in
 * the way (whatTheStackWaitsFor), merges, and follows the merge until GitHub says it is done. Waiting, it rebases the
 * stack wherever whatTheStackWaitsFor says to, then waits again. GitHub's refusal of a rebase or a merge stops it, in
 * GitHub's words, but for a merge GitHub is not ready for yet (isGitHubNotReadyYet), sent again at the next step for 10
 * minutes; a request that could not reach GitHub, or a read that failed, leaves it where it was, saying why
 * (`trouble`), for the next step to try again. Six hours after it started, a merge still waiting stops; one merging
 * when ready has no time cap, and looks at the stack less often the longer it has waited unchanged. Merging one at a time
 * (`oneAtATime`), it merges the lowest open PR alone and then looks at the stack again, until the PR it merges from has
 * merged. A step with nothing to do yet returns `merge` itself.
 */
export async function advanceStackMerge(merge: StackMerge, github: GitHubThroughATab, now: number): Promise<StackMerge> {
  const { step } = merge;
  const pull = { repo: merge.repo, number: merge.number };
  const stop = (reason: string): StackMerge => ({ ...merge, trouble: null, step: { kind: 'stopped', reason } });
  if (!merge.whenReady && (step.kind === 'starting' || step.kind === 'rebasing' || step.kind === 'waiting') && now - merge.startedAt > 6 * 60 * 60_000) {
    return stop('CarbonLayer stopped waiting after 6 hours: the stack still could not merge.');
  }
  // What GitHub says of the stack now decides: merge, rebase, wait or stop. The heads the merge merges are those it saw
  // first (and again after its own rebase); any other means someone pushed. Merging when ready waits through new commits,
  // so it merges the heads it saw last.
  const decide = (readiness: StackReadiness, rebase: boolean): StackMerge => {
    const seen = Object.fromEntries(readiness.prs.map((pr) => [String(pr.number), pr.headOid]));
    const heads = merge.whenReady ? seen : (merge.heads ?? seen);
    // Merging when ready, the checks each open PR's head has, and on a head new since the last look (a push, or its own
    // rebase) those the head before had, which it waits to see on the new one for 10 minutes at most: a workflow that
    // skips the new head never shows up.
    const headChecks = merge.whenReady
      ? Object.fromEntries(
          readiness.prs
            .filter((pr) => pr.state === 'OPEN')
            .map((pr): [string, HeadChecks] => {
              const names = pr.ci.checks.map((check) => check.name);
              const before = merge.headChecks?.[String(pr.number)];
              if (!before) return [String(pr.number), { headOid: pr.headOid, names, expected: [], since: now }];
              if (before.headOid === pr.headOid) return [String(pr.number), { ...before, names }];
              const stillExpected = now - before.since < 10 * 60_000 ? before.expected : [];
              return [String(pr.number), { headOid: pr.headOid, names, expected: [...new Set([...before.names, ...stillExpected])], since: now }];
            }),
        )
      : undefined;
    const notStarted = Object.fromEntries(
      Object.entries(headChecks ?? {}).map(([number, { names, expected, since }]) => [number, now - since < 10 * 60_000 ? expected.filter((name) => !names.includes(name)) : []]),
    );
    const waitsFor = whatTheStackWaitsFor(readiness, {
      heads,
      ignoreOptionalChecks: merge.ignoreOptionalChecks,
      rebase,
      whenReady: merge.whenReady,
      notStarted,
      ...(merge.oneAtATime && { oneAtATime: { trunk: merge.trunk } }),
    });
    switch (waitsFor.kind) {
      case 'stop':
        return stop(waitsFor.reason);
      case 'rebase':
        return { ...merge, ...(headChecks && { headChecks }), trouble: null, step: { kind: 'rebasing', sent: false } };
      case 'merge':
        // One at a time, it merges the lowest open PR, the one whatTheStackWaitsFor found ready; with none left open, the
        // PR it merges from, which the merging step then finds merged.
        return {
          ...merge,
          heads,
          ...(headChecks && { headChecks }),
          trouble: null,
          step: { kind: 'merging', sentAt: null, ...(merge.oneAtATime && { number: readiness.prs.find((pr) => pr.state === 'OPEN')?.number ?? merge.number }) },
        };
      default: {
        if (!merge.whenReady) return { ...merge, heads, trouble: null, step: { kind: 'waiting', for: waitsFor } };
        // Since when the stack has waited for the same thing at the same heads, which paces the next look (below).
        const unchangedSince =
          step.kind === 'waiting' && JSON.stringify(step.for) === JSON.stringify(waitsFor) && JSON.stringify(merge.heads) === JSON.stringify(heads) ? step.unchangedSince : undefined;
        return { ...merge, heads, ...(headChecks && { headChecks }), trouble: null, step: { kind: 'waiting', for: waitsFor, lookedAt: now, unchangedSince: unchangedSince ?? now } };
      }
    }
  };
  // A rebase or a merge GitHub refused stops the merge, in its words. One that never reached a tab is sent again next
  // time; one whose tab went away before it answered may have reached GitHub, so from then on GitHub's state says.
  try {
    switch (step.kind) {
      case 'starting': {
        const readiness = await github.ask('pr.fetchStackReadiness', { ...pull, prs: merge.prs.map((pr) => pr.number) });
        // As `pr.merge` does: nothing newer than what the viewer saw is rebased or merged. Merging when ready waits through
        // new commits.
        if (!merge.whenReady && readiness.prs.find((pr) => pr.number === merge.number)?.headOid !== merge.expectedHeadOid) {
          return stop('New commits were pushed since this page loaded. Reload and review them before merging.');
        }
        return decide(readiness, merge.rebaseFirst);
      }
      case 'rebasing': {
        // The tab's content script writes only to a PR whose page it has loaded; the page names its id too.
        const { id } = await github.ask('pr.fetchHeader', pull);
        try {
          const { complete } = await github.ask(step.sent ? 'pr.followStackRebase' : 'pr.rebaseStack', { prId: id });
          // Rebased, every branch has a new head, and the checks start over: the next look sees them.
          return complete ? { ...merge, heads: null, trouble: null, step: { kind: 'waiting', for: null } } : { ...merge, trouble: null, step: { kind: 'rebasing', sent: true } };
        } catch (error) {
          if (!(error instanceof UnansweredRequest)) return stop(error instanceof Error ? error.message : String(error));
          return { ...merge, trouble: error.message, step: { kind: 'rebasing', sent: step.sent || error.reachedTab } };
        }
      }
      case 'waiting': {
        // Merging when ready may wait for days, for a review say, so it looks again after a quarter of the time the stack
        // has waited unchanged, from 30 s (every alarm) up to 5 minutes: checks that just started are looked at every 30 s
        // while they run, a review that comes after a day is merged within 5 minutes, and an idle stack costs a look (and,
        // with no github.com tab open, a background tab for as long as the look takes) every 5 minutes. The alarm comes
        // every 30 s, give or take: a look due within 5 s is taken now.
        if (merge.whenReady && step.lookedAt !== undefined) {
          const waited = step.lookedAt - (step.unchangedSince ?? step.lookedAt);
          if (now - step.lookedAt + 5_000 < Math.min(5 * 60_000, Math.max(30_000, waited / 4))) return merge;
        }
        return decide(await github.ask('pr.fetchStackReadiness', { ...pull, prs: merge.prs.map((pr) => pr.number) }), false);
      }
      case 'merging': {
        // One at a time, the PR it merges now (`step.number`); else the one the stack merges from. Below that one, the PR
        // merged leaves the next to merge: it looks at the stack again.
        const merging = { ...pull, number: step.number ?? merge.number };
        const onceMerged: StackMerge['step'] = merging.number === merge.number ? { kind: 'merged' } : { kind: 'waiting', for: null };
        const header = await github.ask('pr.fetchHeader', merging);
        if (header.state === 'MERGED') return { ...merge, trouble: null, step: onceMerged };
        if (step.sentAt === null) {
          // GitHub's merge has no head guard; `pr.merge` checks the head is still the one waited for. A merge of a PR
          // whose head the viewer did not see (armed from a PR above it) merges the head it last looked at, and looks first.
          const expectedHeadOid = merge.heads?.[String(merging.number)] ?? merge.expectedHeadOid;
          if (expectedHeadOid === undefined) return { ...merge, trouble: null, step: { kind: 'waiting', for: null } };
          try {
            await github.ask('pr.merge', { prId: header.id, method: merge.method, expectedHeadOid, ...(merge.commit && { commit: merge.commit }) });
          } catch (error) {
            if (!(error instanceof UnansweredRequest)) {
              // Pushed to since it looked, merging when ready looks at the stack again: only GitHub's own refusal stops it.
              if (merge.whenReady && (await github.ask('pr.fetchHeader', merging)).headOid !== expectedHeadOid) return { ...merge, trouble: null, step: { kind: 'waiting', for: null } };
              // GitHub not ready yet merged nothing, so the merge is not sent (`sentAt` stays null) and goes again at the
              // next step, for 10 minutes from GitHub's first such refusal, as GitHub merges a stack in moments otherwise.
              const notReadySince = step.notReadySince ?? now;
              if (isGitHubNotReadyYet(error) && now - notReadySince < 10 * 60_000) return { ...merge, trouble: error.message, step: { kind: 'merging', sentAt: null, notReadySince, number: step.number } };
              return stop(error instanceof Error ? error.message : String(error));
            }
            return { ...merge, trouble: error.message, step: error.reachedTab ? { kind: 'merging', sentAt: now, number: step.number } : step };
          }
          const after = await github.ask('pr.fetchHeader', merging);
          return { ...merge, trouble: null, step: after.state === 'MERGED' ? onceMerged : { kind: 'merging', sentAt: now, number: step.number } };
        }
        // GitHub merges a stack in moments, or says why it cannot; ten minutes without either needs a person.
        if (now - step.sentAt > 10 * 60_000) return stop('GitHub had not merged the stack 10 minutes after CarbonLayer asked it to. See the pull request on GitHub.');
        return { ...merge, trouble: null };
      }
      case 'merged':
      case 'stopped':
        return merge;
    }
  } catch (error) {
    return { ...merge, trouble: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * What stands between the stack and its merge, first things first: a PR merged or closed meanwhile, or pushed to since
 * the merge started (`heads`), and what GitHub's merge box says of the stack's branches (conflicts; a rebase, which is
 * done where GitHub says the stack must be rebased, and where it is only behind its base when `rebase` is asked for, as
 * GitHub's stack merge takes an out-of-date stack as it is); then the checks of every PR: each
 * required one must pass, and unless optional ones are ignored, every other one must finish successfully too (success,
 * neutral or skipped); a failure stops the merge. A draft waits until it is marked ready for review, whatever its
 * checks say. Last, GitHub must say each PR can merge with those below it (its verdict READY, its merge requirements
 * MERGEABLE). Nothing in the way: merge.
 * Merging when ready (`whenReady`) waits through what the stack's author can still fix: a failing check (until it passes,
 * run again or after a push), new commits, and conflicts, of the branch or of the stack, in GitHub's words. It also
 * waits for every optional check to finish, though one that fails does not hold it, and for the checks a PR's head
 * before had to show up on a new head (`notStarted`, by PR number): a pipeline GitHub starts through a webhook reports
 * a moment after the push. It merges the PRs still open, whichever merged meanwhile, and only a closed PR stops it.
 * Merging one at a time (`oneAtATime`), only the lowest open PR is looked at, its own verdict standing for the merge box
 * of the PR the stack merges from until it is that PR: it waits until GitHub has moved it onto the trunk, then for its
 * own checks and verdict, and the PRs above it wait their turn.
 */
export function whatTheStackWaitsFor(
  readiness: StackReadiness,
  {
    heads,
    ignoreOptionalChecks,
    rebase,
    whenReady,
    notStarted = {},
    oneAtATime,
  }: { heads: Record<string, string>; ignoreOptionalChecks: boolean; rebase: boolean; whenReady: boolean; notStarted?: Record<string, string[]>; oneAtATime?: { trunk: string } },
): StackWait | { kind: 'merge' } | { kind: 'rebase' } | { kind: 'stop'; reason: string } {
  const open = whenReady ? readiness.prs.filter((pr) => pr.state !== 'MERGED') : readiness.prs;
  const gone = open.find((pr) => pr.state !== 'OPEN');
  if (gone) return { kind: 'stop', reason: `#${gone.number} was ${gone.state === 'MERGED' ? 'merged' : 'closed'} meanwhile.` };
  const pushedTo = whenReady ? undefined : open.find((pr) => (heads[String(pr.number)] ?? pr.headOid) !== pr.headOid);
  if (pushedTo) return { kind: 'stop', reason: `New commits were pushed to #${pushedTo.number} since the merge started. Review them, then merge again.` };
  // One at a time, the lowest open PR merges next, into the trunk alone. Once the PR below it has merged, GitHub moves it
  // from that PR's branch onto the trunk when the branch is deleted (GitHub's docs, "Creating and deleting branches
  // within your repository"; whether the branch is deleted is the repository's setting, or its author's click): until
  // then it waits, rather than merge into a branch already merged, and changes no base itself.
  const lowest = open[0];
  if (oneAtATime && lowest && lowest.baseRefName !== oneAtATime.trunk) return { kind: 'retarget', number: lowest.number };
  const prs = oneAtATime ? open.slice(0, 1) : open;
  // GitHub's merge box sections about the stack's branches, in its words. Conflicts stop the dialog's merge; merging
  // when ready waits until they are resolved, as its author may resolve them any time. The merge box is that of the PR
  // the stack merges from, the last of its PRs: one at a time, it says nothing of a PR below it, whose own verdict (its
  // merge box's status) holds it instead.
  const conflicts = (reason: string): StackWait | { kind: 'stop'; reason: string } => (whenReady ? { kind: 'conflicts', reason } : { kind: 'stop', reason });
  const box = !oneAtATime || lowest?.number === readiness.prs.at(-1)?.number ? readiness : null;
  const section = box?.stackSection?.kind;
  if (section === 'current-conflicts' || box?.mergeStatus === 'DIRTY') return conflicts('This branch has conflicts that must be resolved');
  if (section === 'conflicts') return conflicts('This stack has conflicts that must be resolved');
  if (section === 'rebase-required' || (rebase && section === 'rebase-optional')) return { kind: 'rebase' };

  let requiredPassed = 0;
  let required = 0;
  let optionalRunning = 0;
  for (const pr of prs) {
    for (const check of pr.ci.checks) {
      const isRequired = pr.requiredCheckNames.includes(check.name);
      const succeeded = check.state === 'SUCCESS' || check.state === 'NEUTRAL' || check.state === 'SKIPPED';
      const failed = check.state === 'FAILURE' || check.state === 'CANCELLED';
      if (failed && (isRequired || !ignoreOptionalChecks) && !whenReady) {
        const what = `${isRequired ? 'Required' : 'Optional'} check "${check.name}" on #${pr.number} ${check.state === 'CANCELLED' ? 'was cancelled' : 'failed'}`;
        return { kind: 'stop', reason: check.description ? `${what}: ${check.description}` : what };
      }
      if (isRequired) {
        required += 1;
        if (succeeded) requiredPassed += 1;
      } else if (!succeeded && !failed && (whenReady || !ignoreOptionalChecks)) {
        optionalRunning += 1;
      }
    }
  }
  // A draft is waited on ahead of its checks: many workflows skip a draft, and nothing merges one until it is marked
  // ready for review.
  const draft = prs.find(({ verdict }) => verdict.status === 'DRAFT');
  if (draft) return { kind: 'github', number: draft.number, status: draft.verdict.status };
  const missing = prs.reduce((count, pr) => count + (notStarted[String(pr.number)]?.length ?? 0), 0);
  if (requiredPassed < required || optionalRunning > 0 || missing > 0) {
    return { kind: 'checks', requiredPassed, required, optionalRunning, ...(missing > 0 && { notStarted: missing }), ...(oneAtATime && lowest && { number: lowest.number }) };
  }
  const notReady = prs.find(({ verdict }) => verdict.status !== 'READY' || (verdict.mergeState !== null && verdict.mergeState !== 'MERGEABLE'));
  if (notReady) return { kind: 'github', number: notReady.number, status: notReady.verdict.status };
  return { kind: 'merge' };
}

/** Whether the stack merge is still under way: not merged, and not stopped. */
export function isUnderWay(merge: StackMerge): boolean {
  return merge.step.kind !== 'merged' && merge.step.kind !== 'stopped';
}

/**
 * Turns "Merge when ready" on for a PR, merging `merging`: in a GitHub-native stack its open PRs from the bottom
 * through this one, or this PR alone once those below it have merged (`oneAtATime`); in a stack GitHub does not know,
 * this PR alone, once it is on the trunk where it is not yet (`oneAtATime`); else this PR alone. One at a time,
 * CarbonLayer merges it itself at once: GitHub's auto-merge would merge this PR into its base, the branch of the PR
 * below it, and GitHub's stack auto-merge would merge those below with it. Otherwise GitHub's own auto-merge first
 * (`pr.setAutoMerge`, its stack auto-merge in a native stack). Where GitHub refuses it as not ready
 * yet (isGitHubNotReadyYet), as while it finishes another operation on the stack ("Another stack operation is in
 * progress. Please try again."), it is asked again (askUntilGitHubIsReady) for 3 minutes from that first refusal
 * (`onBusy`, in GitHub's words). Where GitHub will not turn it on, whatever it answers (a draft, a PR that can merge
 * now, the stack's branches, a PR below not ready, a repository without stack auto-merge, GitHub still not ready after
 * those 3 minutes), CarbonLayer merges it when it is ready instead, in the background: a stack merge `whenReady`, which
 * goes by GitHub's own merge rules and also waits for every optional check to finish (one that fails does not hold it,
 * as on GitHub), rebases the stack before it merges only where GitHub says it must be rebased (whatTheStackWaitsFor),
 * and merges with the commit GitHub proposes then. So the switch stays on whatever state the PR and its stack are in:
 * it is remembered, which does not mean it will merge. `signal` stops it asking, before a request and while it waits,
 * rejecting with its reason and arming nothing. Resolves with who will merge it.
 */
export async function mergeWhenReady(
  prId: string,
  merging: Pick<StackMergeRequest, 'repo' | 'number' | 'prs' | 'trunk' | 'method' | 'expectedHeadOid' | 'oneAtATime'>,
  source: { setAutoMerge(prId: string, enabled: boolean, method: MergeMethod): Promise<void>; startStackMerge(request: StackMergeRequest): Promise<void> },
  { signal, onBusy }: { signal?: AbortSignal; onBusy?: (refusal: string) => void } = {},
): Promise<'github' | 'carbonlayer'> {
  if (merging.oneAtATime) {
    signal?.throwIfAborted();
    await source.startStackMerge({ ...merging, ignoreOptionalChecks: true, rebaseFirst: false, whenReady: true });
    return 'carbonlayer';
  }
  // On offstreetparking/core (2026-11-25) GitHub refused it right after a PR below merged and every branch of the
  // stack was force-pushed, and took the same request less than two minutes later with checks still running: what it
  // waits for is another stack operation, not the checks. Which operation held it is UNVERIFIED.
  try {
    await askUntilGitHubIsReady(() => source.setAutoMerge(prId, true, merging.method), { giveUpAfter: 3 * 60_000, signal, onNotReady: onBusy });
    return 'github';
  } catch (error) {
    // Stopped by the reader's next change, or by leaving the page: nothing to arm.
    if (signal?.aborted) throw error;
    // None of GitHub's refusals of auto-merge says the viewer may not merge at all
    // (docs/research/github-web-mutations.md, item 4, "Refusals"; what GitHub answers such a viewer is UNVERIFIED):
    // armed for one, CarbonLayer's own merge stops at its merge, in GitHub's words.
  }
  await source.startStackMerge({ ...merging, ignoreOptionalChecks: true, rebaseFirst: false, whenReady: true });
  return 'carbonlayer';
}

/**
 * What carries on of CarbonLayer's own "Merge when ready" for several PRs once it is turned off for one of them, as it
 * is each PR's own: one an earlier build armed for a stack GitHub does not know, one at a time, merges the others as it
 * did, the PRs above that one waiting until it has merged by other means and GitHub has moved them onto the trunk; a
 * native stack's merges as one through GitHub's stack merge from its top, which would merge that PR with those below it,
 * so the PRs below it keep merging as one, from the PR right below it, and those above it go on one at a time.
 */
export function mergesLeftWithout(merge: StackMerge, number: number): StackMergeRequest[] {
  const at = merge.prs.findIndex((pr) => pr.number === number);
  const parts = merge.oneAtATime
    ? [{ prs: merge.prs.filter((pr) => pr.number !== number), oneAtATime: true }]
    : [
        { prs: merge.prs.slice(0, at), oneAtATime: false },
        { prs: merge.prs.slice(at + 1), oneAtATime: true },
      ];
  return parts.flatMap(({ prs, oneAtATime }): StackMergeRequest[] => {
    const top = prs.at(-1);
    if (!top) return [];
    // The head the viewer saw is that of the PR it merged from; of another, the one it last looked at, if it looked.
    const expectedHeadOid = top.number === merge.number ? merge.expectedHeadOid : merge.heads?.[String(top.number)];
    return [
      {
        repo: merge.repo,
        number: top.number,
        prs,
        trunk: merge.trunk,
        method: merge.method,
        ...(expectedHeadOid !== undefined && { expectedHeadOid }),
        ignoreOptionalChecks: merge.ignoreOptionalChecks,
        rebaseFirst: merge.rebaseFirst,
        whenReady: true,
        ...(oneAtATime && { oneAtATime: true }),
      },
    ];
  });
}

/** Whether GitHub refused a request because it is not ready for it yet (NOT_READY_YET): the same request may go again. */
export function isGitHubNotReadyYet(error: unknown): error is Error {
  return error instanceof Error && Object.values(NOT_READY_YET).some((refusal) => refusal.test(error.message));
}

/**
 * Sends a request (`send`) and, while GitHub refuses it as not ready yet (isGitHubNotReadyYet), sends it again: 2 s
 * later, then each time 1.5 times as long after, up to 15 s, for `giveUpAfter` ms from its first such refusal, after
 * which GitHub's last refusal is the caller's. `onNotReady` hears that first refusal, in GitHub's words; `signal` stops
 * it, before a request and while it waits, rejecting with its reason. Any other refusal is passed on at once.
 */
export async function askUntilGitHubIsReady<T>(
  send: () => Promise<T>,
  { giveUpAfter, signal, onNotReady }: { giveUpAfter: number; signal?: AbortSignal; onNotReady?: (refusal: string) => void },
): Promise<T> {
  let refusedSince: number | undefined;
  for (let wait = 2_000; ; wait = Math.min(wait * 1.5, 15_000)) {
    signal?.throwIfAborted();
    try {
      return await send();
    } catch (error) {
      if (!isGitHubNotReadyYet(error)) throw error;
      if (refusedSince === undefined) {
        refusedSince = Date.now();
        onNotReady?.(error.message);
      }
      if (Date.now() - refusedSince >= giveUpAfter) throw error;
    }
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, wait);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }
}

/** GitHub, asked through a github.com tab's content script: the RPC the app's frame makes (src/lib/rpc.ts). */
export interface GitHubThroughATab {
  /** Rejects with UnansweredRequest when no tab answered, with the content script's failure otherwise. */
  ask<M extends RpcMethod>(method: M, args: RpcMethods[M]['args']): Promise<RpcMethods[M]['result']>;
}

/**
 * A request no github.com tab answered: none could be reached (`reachedTab` false, so GitHub was not asked), or the one
 * asked went away before it answered, so whether GitHub got the request is unknown.
 */
export class UnansweredRequest extends Error {
  constructor(
    message: string,
    readonly reachedTab: boolean,
  ) {
    super(message);
  }
}

/**
 * What GitHub is still to say before the stack can merge: its checks so far, or the first PR GitHub has not said can
 * merge (a draft's status DRAFT); merging when ready, also conflicts, in GitHub's words, and merging one at a time, the
 * lowest open PR's move onto the trunk (`retarget`). A merge an earlier build stored while merging when ready may wait
 * for a rebase of the stack (`stack-rebase`): this build rebases it at its next look instead, and still reads it, as
 * stack merges with one it cannot read are forgotten whole (readStackMerges in entrypoints/background.ts).
 */
const stackWaitSchema = z.discriminatedUnion('kind', [
  /**
   * `notStarted`: merging when ready, the checks the PRs' heads before had that their new heads do not show yet.
   * `number`: merging one at a time, the PR whose checks they are, the lowest open one; absent, those of every PR.
   */
  z.object({ kind: z.literal('checks'), requiredPassed: z.number(), required: z.number(), optionalRunning: z.number(), notStarted: z.optional(z.number()), number: z.optional(z.number()) }),
  z.object({ kind: z.literal('github'), number: z.number(), status: z.nullable(z.string()) }),
  z.object({ kind: z.literal('conflicts'), reason: z.string() }),
  z.object({ kind: z.literal('stack-rebase') }),
  /**
   * Merging one at a time, the lowest open PR, still on the branch of a PR merged below it, until GitHub moves it onto
   * the trunk.
   */
  z.object({ kind: z.literal('retarget'), number: z.number() }),
]);

export type StackWait = z.infer<typeof stackWaitSchema>;

/**
 * What merging when ready knows of a PR's checks: its head as it last looked and the names of the checks on it; on a head
 * new since a look before, `expected` names the checks the head before had, and `since` is when it first saw this head.
 */
const headChecksSchema = z.object({ headOid: z.string(), names: z.array(z.string()), expected: z.array(z.string()), since: z.number() });

type HeadChecks = z.infer<typeof headChecksSchema>;

/** What the stack merge dialog (src/pr/MergeStackDialog.tsx) asks for. */
export const stackMergeRequestSchema = z.object({
  repo: repoRefSchema,
  /** The PR the stack merges from, the last of `prs`. */
  number: z.number(),
  /** The open PRs it merges, bottom first, as the dialog listed them. */
  prs: z.array(z.object({ number: z.number(), title: z.string() })),
  trunk: z.string(),
  method: mergeMethodSchema,
  /** The merge commit the viewer wrote; GitHub's proposal without one. */
  commit: z.optional(mergeCommit),
  /**
   * The head of the PR it merges from as the viewer saw it: one pushed since stops the dialog's merge before anything is
   * sent (merging when ready waits through new commits). Absent where merging when ready was armed for a PR from the
   * page of a PR above it, whose head the viewer did not see: it merges the head it last looked at.
   */
  expectedHeadOid: z.optional(z.string()),
  /** "Ignore optional CI status checks during merge process": unticked, every check must finish successfully too. */
  ignoreOptionalChecks: z.boolean(),
  /**
   * "Always rebase branches before merge": GitHub's Rebase stack first also when its merge box says the stack is only
   * behind its base. A stack GitHub says must be rebased is rebased either way; unticked, one behind its base merges as
   * it is, as GitHub's stack merge takes it.
   */
  rebaseFirst: z.boolean(),
  /**
   * Armed by "Merge when ready" where GitHub will not turn its own auto-merge on (mergeWhenReady), rather than started
   * from the merge dialog, for a stack or a PR alone: it waits with no time cap through failing checks, missing
   * reviews, a draft, conflicts and new commits, and for every check to finish, optional ones too whatever
   * `ignoreOptionalChecks` says, rebases the stack itself only where it must be rebased, and stops only on a closed PR,
   * or a rebase or merge GitHub refused.
   */
  whenReady: z.boolean(),
  /**
   * Merging when ready a PR that is not on the trunk, of a stack GitHub does not know (Graphite's comment, or the
   * branches), or of a native stack without the open PRs below it: `prs` merge one at a time, the lowest open one first,
   * each into the trunk once GitHub has moved it there, by its own checks and GitHub's verdict on it alone
   * (whatTheStackWaitsFor). "Merge when ready" arms one for each PR alone, whose `prs` is that PR; an earlier build armed
   * one for the open PRs from the bottom of its line through it. Absent in a merge that merges as one, and in those an
   * earlier build still stored.
   */
  oneAtATime: z.optional(z.literal(true)),
});

export type StackMergeRequest = z.infer<typeof stackMergeRequestSchema>;

/** A stack merge under way, or one that ended: what was asked for, and where it is. */
export const stackMergeSchema = z.extend(stackMergeRequestSchema, {
  id: z.string(),
  /** When it started, in ms since the epoch. */
  startedAt: z.number(),
  /** Each PR's head commit as the merge first saw it (and again after its own rebase), by number; null until then. */
  heads: z.nullable(z.record(z.string(), z.string())),
  /** Merging when ready, what it knows of each open PR's checks, by number (HeadChecks); absent until it looked. */
  headChecks: z.optional(z.record(z.string(), headChecksSchema)),
  step: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('starting') }),
    /** `sent` once GitHub has been asked to rebase (or may have been). */
    z.object({ kind: z.literal('rebasing'), sent: z.boolean() }),
    /**
     * `for` is null until the stack has been looked at. Merging when ready, `lookedAt` is when it last looked and
     * `unchangedSince` since when the stack has waited for the same thing at the same heads, which pace its next look.
     */
    z.object({ kind: z.literal('waiting'), for: z.nullable(stackWaitSchema), lookedAt: z.optional(z.number()), unchangedSince: z.optional(z.number()) }),
    /**
     * `sentAt` once GitHub has been asked to merge (or may have been); `notReadySince` from GitHub's first refusal of the
     * merge as not ready yet (isGitHubNotReadyYet), absent until then; `number`, merging one at a time, the PR it merges,
     * else absent: the stack merges from `number`.
     */
    z.object({ kind: z.literal('merging'), sentAt: z.nullable(z.number()), notReadySince: z.optional(z.number()), number: z.optional(z.number()) }),
    z.object({ kind: z.literal('merged') }),
    z.object({ kind: z.literal('stopped'), reason: z.string() }),
  ]),
  /** Why GitHub could not be asked, did not answer, or was not ready yet, the last time; the next step tries again. */
  trouble: z.nullable(z.string()),
});

export type StackMerge = z.infer<typeof stackMergeSchema>;

/** The stack merges in storage.local, under STACK_MERGES. */
export const stackMergesSchema = z.array(stackMergeSchema);

/** What a PR page sends the background: start a stack merge, replacing any of the same PRs, or drop one (cancel, dismiss). */
export const stackMergeMessage = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('carbonlayer-start-stack-merge'), request: stackMergeRequestSchema }),
  z.object({ kind: z.literal('carbonlayer-drop-stack-merge'), id: z.string() }),
]);
