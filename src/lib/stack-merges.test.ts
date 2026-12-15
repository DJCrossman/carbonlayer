import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CheckRunSummary, PrStages, StackReadiness } from './model';
import type { RpcMethod, RpcMethods } from './rpc';
import {
  UnansweredRequest,
  advanceStackMerge,
  askUntilGitHubIsReady,
  isUnderWay,
  mergeWhenReady,
  mergesLeftWithout,
  stackMergeMessage,
  stackMergesSchema,
  whatTheStackWaitsFor,
  type GitHubThroughATab,
  type StackMerge,
  type StackMergeRequest,
} from './stack-merges';

const HOUR = 60 * 60_000;

/** What `line` changes of a PR, by number: its checks, the build only and passed otherwise, and any other field. */
type LineChanges = Record<number, Partial<StackReadiness['prs'][number]> & { checks?: CheckRunSummary[] }>;

describe('whatTheStackWaitsFor', () => {
  const waitsFor = (
    readiness: StackReadiness,
    options: Partial<{ heads: Record<string, string>; ignoreOptionalChecks: boolean; rebase: boolean; whenReady: boolean; notStarted: Record<string, string[]>; oneAtATime: { trunk: string } }> = {},
  ) =>
    whatTheStackWaitsFor(readiness, { heads: { '41': 'h41', '42': 'h42' }, ignoreOptionalChecks: true, rebase: false, whenReady: false, ...options });

  it('merges once every required check has passed and GitHub says each PR can merge with those below it', () => {
    expect(waitsFor(stack())).toEqual({ kind: 'merge' });
  });

  it('waits for the required checks of every PR, counting them, and past optional ones it ignores', () => {
    const readiness = stack({ 41: [check('build', 'PENDING'), check('lint', 'PENDING')], 42: [check('build', 'SUCCESS'), check('test', 'NEUTRAL'), check('deploy-preview', 'FAILURE')] });
    expect(waitsFor(readiness)).toEqual({ kind: 'checks', requiredPassed: 2, required: 4, optionalRunning: 0 });
  });

  it('waits for optional checks too when they are not ignored, and merges once each finished successfully', () => {
    const running = stack({ 42: [check('build', 'SUCCESS'), check('test', 'SUCCESS'), check('deploy-preview', 'PENDING'), check('docs', 'SKIPPED')] });
    expect(waitsFor(running, { ignoreOptionalChecks: false })).toEqual({ kind: 'checks', requiredPassed: 4, required: 4, optionalRunning: 1 });
    expect(waitsFor(running)).toEqual({ kind: 'merge' });
    const finished = stack({ 42: [check('build', 'SUCCESS'), check('test', 'SUCCESS'), check('deploy-preview', 'NEUTRAL'), check('docs', 'SKIPPED')] });
    expect(waitsFor(finished, { ignoreOptionalChecks: false })).toEqual({ kind: 'merge' });
  });

  it('stops on a failing required check, naming it and its PR in what GitHub says of it', () => {
    const readiness = stack({ 41: [check('build', 'FAILURE', 'Failing after 2m'), check('lint', 'PENDING')] });
    expect(waitsFor(readiness)).toEqual({ kind: 'stop', reason: 'Required check "build" on #41 failed: Failing after 2m' });
    expect(waitsFor(stack({ 42: [check('build', 'SUCCESS'), check('test', 'CANCELLED')] }))).toEqual({ kind: 'stop', reason: 'Required check "test" on #42 was cancelled' });
  });

  it('stops on a failing optional check only when optional checks are not ignored', () => {
    const readiness = stack({ 42: [check('build', 'SUCCESS'), check('test', 'SUCCESS'), check('deploy-preview', 'FAILURE')] });
    expect(waitsFor(readiness)).toEqual({ kind: 'merge' });
    expect(waitsFor(readiness, { ignoreOptionalChecks: false })).toEqual({ kind: 'stop', reason: 'Optional check "deploy-preview" on #42 failed' });
  });

  it("waits for GitHub's verdict on each PR, the first not ready named with what GitHub says", () => {
    expect(waitsFor(stack({}, { 41: { status: 'BLOCKED_DOWNSTACK', mergeState: 'MERGEABLE' } }))).toEqual({ kind: 'github', number: 41, status: 'BLOCKED_DOWNSTACK' });
    expect(waitsFor(stack({}, { 42: { status: 'READY', mergeState: 'MERGEABLE_IF_STATUSES_PASS' } }))).toEqual({ kind: 'github', number: 42, status: 'READY' });
    expect(waitsFor(stack({}, { 42: { status: null, mergeState: null } }))).toEqual({ kind: 'github', number: 42, status: null });
    expect(waitsFor(stack({}, { 42: { status: 'READY', mergeState: null } }))).toEqual({ kind: 'merge' });
  });

  it('stops when a PR was merged or closed, or pushed to since the merge started', () => {
    expect(waitsFor({ ...stack(), prs: stack().prs.map((pr) => (pr.number === 41 ? { ...pr, state: 'CLOSED' } : pr)) })).toEqual({ kind: 'stop', reason: '#41 was closed meanwhile.' });
    expect(waitsFor({ ...stack(), prs: stack().prs.map((pr) => (pr.number === 42 ? { ...pr, state: 'MERGED' } : pr)) })).toEqual({ kind: 'stop', reason: '#42 was merged meanwhile.' });
    expect(waitsFor(stack(), { heads: { '41': 'h41', '42': 'older' } })).toEqual({ kind: 'stop', reason: 'New commits were pushed to #42 since the merge started. Review them, then merge again.' });
  });

  it("rebases a stack GitHub says must be rebased, and one behind its base only when asked; stops on conflicts, in GitHub's words", () => {
    const outdated = { ...stack(), stackSection: { kind: 'rebase-optional', baseRefName: 'main', viewerCanRebase: true } } as const;
    const diverged = { ...stack(), stackSection: { kind: 'rebase-required', baseRefName: 'main', viewerCanRebase: true } } as const;
    expect(waitsFor(outdated, { rebase: true })).toEqual({ kind: 'rebase' });
    expect(waitsFor(diverged, { rebase: true })).toEqual({ kind: 'rebase' });
    expect(waitsFor(outdated)).toEqual({ kind: 'merge' });
    expect(waitsFor(diverged)).toEqual({ kind: 'rebase' });
    expect(waitsFor({ ...stack(), stackSection: { kind: 'conflicts', baseRefName: 'main', viewerCanRebase: false } }, { rebase: true })).toEqual({
      kind: 'stop',
      reason: 'This stack has conflicts that must be resolved',
    });
    expect(waitsFor({ ...stack(), mergeStatus: 'DIRTY' })).toEqual({ kind: 'stop', reason: 'This branch has conflicts that must be resolved' });
  });

  describe('merging when ready', () => {
    const whenReady = { whenReady: true } as const;

    it('merges once every required check of the open PRs has passed and GitHub says each can merge, optional checks aside', () => {
      expect(waitsFor(stack(), whenReady)).toEqual({ kind: 'merge' });
      expect(waitsFor(stack({ 42: [check('build', 'SUCCESS'), check('test', 'SUCCESS'), check('deploy-preview', 'FAILURE')] }), whenReady)).toEqual({ kind: 'merge' });
    });

    it('waits for optional checks still running too, though one that failed does not hold it', () => {
      expect(waitsFor(stack({ 42: [check('build', 'SUCCESS'), check('test', 'SUCCESS'), check('Analyze', 'PENDING')] }), whenReady)).toEqual({
        kind: 'checks',
        requiredPassed: 4,
        required: 4,
        optionalRunning: 1,
      });
      expect(waitsFor(stack({ 42: [check('build', 'SUCCESS'), check('test', 'SUCCESS'), check('Analyze', 'FAILURE')] }), whenReady)).toEqual({ kind: 'merge' });
    });

    it('waits for the checks the heads before had to show up, counting them', () => {
      expect(waitsFor(stack(), { ...whenReady, notStarted: { '41': [], '42': ['Analyze', 'e2e'] } })).toEqual({ kind: 'checks', requiredPassed: 4, required: 4, optionalRunning: 0, notStarted: 2 });
    });

    it('keeps waiting through a failing or cancelled required check, counting it as not passed', () => {
      expect(waitsFor(stack({ 41: [check('build', 'FAILURE', 'Failing after 2m'), check('lint', 'SUCCESS')] }), whenReady)).toEqual({ kind: 'checks', requiredPassed: 3, required: 4, optionalRunning: 0 });
      expect(waitsFor(stack({ 42: [check('build', 'SUCCESS'), check('test', 'CANCELLED')] }), whenReady)).toEqual({ kind: 'checks', requiredPassed: 3, required: 4, optionalRunning: 0 });
    });

    it('keeps waiting while GitHub says a PR cannot merge yet, missing reviews among the reasons', () => {
      expect(waitsFor(stack({}, { 41: { status: 'NOT_READY', mergeState: 'BLOCKED' } }), whenReady)).toEqual({ kind: 'github', number: 41, status: 'NOT_READY' });
    });

    it('keeps waiting through new commits', () => {
      expect(waitsFor(stack(), { ...whenReady, heads: { '41': 'h41', '42': 'older' } })).toEqual({ kind: 'merge' });
    });

    it('rebases a stack GitHub says must be rebased at once, its checks still running', () => {
      const diverged = { ...stack({ 41: [check('build', 'PENDING'), check('lint', 'SUCCESS')] }), stackSection: { kind: 'rebase-required', baseRefName: 'main', viewerCanRebase: true } } as const;
      expect(waitsFor(diverged, whenReady)).toEqual({ kind: 'rebase' });
    });

    it('waits for the checks of a stack behind its base', () => {
      const outdated = { ...stack({ 41: [check('build', 'PENDING'), check('lint', 'SUCCESS')] }), stackSection: { kind: 'rebase-optional', baseRefName: 'main', viewerCanRebase: true } } as const;
      expect(waitsFor(outdated, whenReady)).toEqual({ kind: 'checks', requiredPassed: 3, required: 4, optionalRunning: 0 });
    });

    it('merges a stack behind its base as it is, as GitHub\'s stack merge takes it', () => {
      expect(waitsFor({ ...stack(), stackSection: { kind: 'rebase-optional', baseRefName: 'main', viewerCanRebase: true } }, whenReady)).toEqual({ kind: 'merge' });
    });

    it('stops on a closed PR', () => {
      expect(waitsFor({ ...stack(), prs: stack().prs.map((pr) => (pr.number === 41 ? { ...pr, state: 'CLOSED' } : pr)) }, whenReady)).toEqual({ kind: 'stop', reason: '#41 was closed meanwhile.' });
    });

    it("waits on conflicts, the stack's or the branch's, in GitHub's words, as their author may resolve them", () => {
      expect(waitsFor({ ...stack(), stackSection: { kind: 'conflicts', baseRefName: 'main', viewerCanRebase: false } }, whenReady)).toEqual({ kind: 'conflicts', reason: 'This stack has conflicts that must be resolved' });
      expect(waitsFor({ ...stack(), stackSection: { kind: 'current-conflicts', baseRefName: 'main', viewerCanRebase: false } }, whenReady)).toEqual({ kind: 'conflicts', reason: 'This branch has conflicts that must be resolved' });
      expect(waitsFor({ ...stack(), mergeStatus: 'DIRTY' }, whenReady)).toEqual({ kind: 'conflicts', reason: 'This branch has conflicts that must be resolved' });
    });

    it('waits for a draft to be marked ready for review, ahead of its checks', () => {
      expect(waitsFor(stack({ 42: [check('build', 'PENDING'), check('test', 'PENDING')] }, { 42: { status: 'DRAFT', mergeState: null } }), whenReady)).toEqual({ kind: 'github', number: 42, status: 'DRAFT' });
    });

    it('merges the PRs still open, whichever merged meanwhile', () => {
      const merged41 = { ...stack({ 41: [check('build', 'FAILURE')] }, { 41: { status: null, mergeState: null } }), prs: stack().prs.map((pr) => (pr.number === 41 ? { ...pr, state: 'MERGED' as const } : pr)) };
      expect(waitsFor(merged41, whenReady)).toEqual({ kind: 'merge' });
    });

    describe('one PR at a time, in a stack GitHub does not know', () => {
      const oneAtATime = { whenReady: true, oneAtATime: { trunk: 'main' } } as const;

      it('merges the lowest open PR once its checks pass and GitHub says it can merge, whatever those above it say', () => {
        const above = line([50, 51], { 51: { checks: [check('build', 'PENDING')], verdict: { status: 'DRAFT', mergeState: null } } });
        expect(waitsFor(above, oneAtATime)).toEqual({ kind: 'merge' });
      });

      it("waits for the lowest open PR's checks, naming it, while the one above it is ready", () => {
        expect(waitsFor(line([50, 51], { 50: { checks: [check('build', 'PENDING')] } }), oneAtATime)).toEqual({ kind: 'checks', requiredPassed: 0, required: 1, optionalRunning: 0, number: 50 });
        expect(waitsFor(line([50, 51], { 50: { verdict: { status: 'BLOCKED', mergeState: null } } }), oneAtATime)).toEqual({ kind: 'github', number: 50, status: 'BLOCKED' });
      });

      it('waits for GitHub to move the next PR onto the trunk once the one below it merged, then for its own checks', () => {
        expect(waitsFor(line([50, 51], { 50: { state: 'MERGED' } }), oneAtATime)).toEqual({ kind: 'retarget', number: 51 });
        const moved = line([50, 51], { 50: { state: 'MERGED' }, 51: { baseRefName: 'main', checks: [check('build', 'PENDING')] } });
        expect(waitsFor(moved, oneAtATime)).toEqual({ kind: 'checks', requiredPassed: 0, required: 1, optionalRunning: 0, number: 51 });
        expect(waitsFor(line([50, 51], { 50: { state: 'MERGED' }, 51: { baseRefName: 'main' } }), oneAtATime)).toEqual({ kind: 'merge' });
      });

      it("reads the merge box, the top PR's, only once the top PR is the lowest open one", () => {
        expect(waitsFor({ ...line([50, 51]), mergeStatus: 'DIRTY' }, oneAtATime)).toEqual({ kind: 'merge' });
        expect(waitsFor({ ...line([50, 51], { 50: { state: 'MERGED' }, 51: { baseRefName: 'main' } }), mergeStatus: 'DIRTY' }, oneAtATime)).toEqual({
          kind: 'conflicts',
          reason: 'This branch has conflicts that must be resolved',
        });
      });

      it('stops on a closed PR anywhere in the stack', () => {
        expect(waitsFor(line([50, 51, 52], { 52: { state: 'CLOSED' } }), oneAtATime)).toEqual({ kind: 'stop', reason: '#52 was closed meanwhile.' });
      });
    });
  });
});

describe('advanceStackMerge', () => {
  it('starts by looking at the stack and, with nothing to wait for, merges at once with the heads it saw', async () => {
    const github = gitHub({ 'pr.fetchStackReadiness': () => stack() });
    const next = await advanceStackMerge(merge(), github, START);
    expect(next.step).toEqual({ kind: 'merging', sentAt: null });
    expect(next.heads).toEqual({ '41': 'h41', '42': 'h42' });
    expect(github.asked).toEqual([['pr.fetchStackReadiness', { repo: REPO, number: 42, prs: [41, 42] }]]);
  });

  it('stops before anything is sent when the PR it merges from has a newer head than the viewer saw', async () => {
    const github = gitHub({ 'pr.fetchStackReadiness': () => stack() });
    const next = await advanceStackMerge(merge({ expectedHeadOid: 'older' }), github, START);
    expect(next.step).toEqual({ kind: 'stopped', reason: 'New commits were pushed since this page loaded. Reload and review them before merging.' });
  });

  it('rebases an out-of-date stack first when asked to, once, then waits for the checks of the new heads', async () => {
    const outdated = { ...stack(), stackSection: { kind: 'rebase-optional', baseRefName: 'main', viewerCanRebase: true } } as const;
    const github = gitHub({ 'pr.fetchStackReadiness': () => outdated, 'pr.fetchHeader': () => header(), 'pr.rebaseStack': () => ({ complete: true }) });
    const rebasing = await advanceStackMerge(merge(), github, START);
    expect(rebasing.step).toEqual({ kind: 'rebasing', sent: false });
    const rebased = await advanceStackMerge(rebasing, github, START + 1000);
    expect(rebased.step).toEqual({ kind: 'waiting', for: null });
    expect(rebased.heads).toBeNull();
    expect(github.asked.map(([method]) => method)).toEqual(['pr.fetchStackReadiness', 'pr.fetchHeader', 'pr.rebaseStack']);
    expect(github.asked[2]).toEqual(['pr.rebaseStack', { prId: 'PR_42' }]);
    // Unticked, the same stack merges as it is.
    const asIs = await advanceStackMerge(merge({ rebaseFirst: false }), github, START);
    expect(asIs.step).toEqual({ kind: 'merging', sentAt: null });
  });

  it('rebases a stack GitHub says must be rebased first, unticked too, as it could never merge otherwise', async () => {
    const diverged = { ...stack(), stackSection: { kind: 'rebase-required', baseRefName: 'main', viewerCanRebase: true } } as const;
    const github = gitHub({ 'pr.fetchStackReadiness': () => diverged, 'pr.fetchHeader': () => header(), 'pr.rebaseStack': () => ({ complete: true }) });
    const rebasing = await advanceStackMerge(merge({ rebaseFirst: false }), github, START);
    expect(rebasing.step).toEqual({ kind: 'rebasing', sent: false });
    expect((await advanceStackMerge(rebasing, github, START + 1000)).step).toEqual({ kind: 'waiting', for: null });
    expect(github.asked.map(([method]) => method)).toEqual(['pr.fetchStackReadiness', 'pr.fetchHeader', 'pr.rebaseStack']);
  });

  it('follows a rebase GitHub is still at, and stops on one it stopped, in its words', async () => {
    const github = gitHub({ 'pr.fetchHeader': () => header(), 'pr.rebaseStack': () => ({ complete: false }), 'pr.followStackRebase': () => ({ complete: false }) });
    const sent = await advanceStackMerge(merge({ step: { kind: 'rebasing', sent: false } }), github, START);
    expect(sent.step).toEqual({ kind: 'rebasing', sent: true });
    const still = await advanceStackMerge(sent, github, START + 30_000);
    expect(still.step).toEqual({ kind: 'rebasing', sent: true });
    expect(github.asked.map(([method]) => method)).toEqual(['pr.fetchHeader', 'pr.rebaseStack', 'pr.fetchHeader', 'pr.followStackRebase']);
    const conflicted = gitHub({
      'pr.fetchHeader': () => header(),
      'pr.followStackRebase': () => {
        throw new Error('Rebasing was stopped due to merge conflicts. Resolve the merge conflicts in pull request #41, then try to rebase this stack again.');
      },
    });
    expect((await advanceStackMerge(sent, conflicted, START + 60_000)).step).toEqual({
      kind: 'stopped',
      reason: 'Rebasing was stopped due to merge conflicts. Resolve the merge conflicts in pull request #41, then try to rebase this stack again.',
    });
  });

  it('waits while checks run, saying how far they got, then merges once they pass', async () => {
    let checks: StackReadiness = stack({ 41: [check('build', 'PENDING'), check('lint', 'SUCCESS')] });
    const github = gitHub({ 'pr.fetchStackReadiness': () => checks });
    const waiting = await advanceStackMerge(merge({ step: { kind: 'waiting', for: null } }), github, START);
    expect(waiting.step).toEqual({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 3, required: 4, optionalRunning: 0 } });
    expect(waiting.heads).toEqual({ '41': 'h41', '42': 'h42' });
    checks = stack();
    expect((await advanceStackMerge(waiting, github, START + 30_000)).step).toEqual({ kind: 'merging', sentAt: null });
  });

  it('stops a merge whose required check failed, or whose PR someone pushed to, while it waited', async () => {
    const failing = gitHub({ 'pr.fetchStackReadiness': () => stack({ 42: [check('build', 'SUCCESS'), check('test', 'FAILURE')] }) });
    const waiting = merge({ heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'waiting', for: null } });
    expect((await advanceStackMerge(waiting, failing, START)).step).toEqual({ kind: 'stopped', reason: 'Required check "test" on #42 failed' });
    const pushed = gitHub({ 'pr.fetchStackReadiness': () => ({ ...stack(), prs: stack().prs.map((pr) => (pr.number === 41 ? { ...pr, headOid: 'newer' } : pr)) }) });
    expect((await advanceStackMerge(waiting, pushed, START)).step).toEqual({
      kind: 'stopped',
      reason: 'New commits were pushed to #41 since the merge started. Review them, then merge again.',
    });
  });

  it('keeps its step when GitHub could not be asked, saying why, and stops after six hours of waiting', async () => {
    const unreachable = gitHub({
      'pr.fetchStackReadiness': () => {
        throw new UnansweredRequest('No github.com tab could ask GitHub; CarbonLayer tries again in a moment', false);
      },
    });
    const waiting = merge({ step: { kind: 'waiting', for: { kind: 'checks', requiredPassed: 1, required: 2, optionalRunning: 0 } } });
    expect(await advanceStackMerge(waiting, unreachable, START)).toEqual({ ...waiting, trouble: 'No github.com tab could ask GitHub; CarbonLayer tries again in a moment' });
    expect((await advanceStackMerge(waiting, unreachable, START + 6 * HOUR + 1)).step).toEqual({
      kind: 'stopped',
      reason: 'CarbonLayer stopped waiting after 6 hours: the stack still could not merge.',
    });
  });

  it('merges from the PR at the top with the method, the commit written and the head it waited for, and is merged once GitHub says so', async () => {
    let state: PrStages['header']['state'] = 'OPEN';
    const github = gitHub({
      'pr.fetchHeader': () => header({ state }),
      'pr.merge': () => {
        state = 'MERGED';
      },
    });
    const commit = { commitTitle: 'Merge the stack', commitMessage: 'Two PRs' };
    const next = await advanceStackMerge(merge({ method: 'MERGE', commit, heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'merging', sentAt: null } }), github, START);
    expect(next.step).toEqual({ kind: 'merged' });
    expect(github.asked).toEqual([
      ['pr.fetchHeader', { repo: REPO, number: 42 }],
      ['pr.merge', { prId: 'PR_42', method: 'MERGE', expectedHeadOid: 'h42', commit }],
      ['pr.fetchHeader', { repo: REPO, number: 42 }],
    ]);
  });

  it("stops on a merge GitHub refused, in its words; one whose answer was lost is followed by the PR's state", async () => {
    const merging = merge({ heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'merging', sentAt: null } });
    const refused = gitHub({
      'pr.fetchHeader': () => header(),
      'pr.merge': () => {
        throw new Error('Pull request is not mergeable');
      },
    });
    expect((await advanceStackMerge(merging, refused, START)).step).toEqual({ kind: 'stopped', reason: 'Pull request is not mergeable' });
    const lost = gitHub({
      'pr.fetchHeader': () => header(),
      'pr.merge': () => {
        throw new UnansweredRequest('The github.com tab went away before GitHub answered pr.merge', true);
      },
    });
    const unknown = await advanceStackMerge(merging, lost, START);
    expect(unknown.step).toEqual({ kind: 'merging', sentAt: START });
    expect(unknown.trouble).toBe('The github.com tab went away before GitHub answered pr.merge');
    // Never sent: sent again next time.
    const notSent = gitHub({
      'pr.fetchHeader': () => header(),
      'pr.merge': () => {
        throw new UnansweredRequest('No github.com tab could ask GitHub; CarbonLayer tries again in a moment', false);
      },
    });
    expect((await advanceStackMerge(merging, notSent, START)).step).toEqual({ kind: 'merging', sentAt: null });
    // Sent: merged once GitHub says so, given up on after ten minutes, and never sent twice.
    const open = gitHub({ 'pr.fetchHeader': () => header() });
    expect((await advanceStackMerge(unknown, open, START + 60_000)).step).toEqual({ kind: 'merging', sentAt: START });
    expect((await advanceStackMerge(unknown, open, START + 11 * 60_000)).step).toEqual({
      kind: 'stopped',
      reason: 'GitHub had not merged the stack 10 minutes after CarbonLayer asked it to. See the pull request on GitHub.',
    });
    expect(open.asked.map(([method]) => method)).toEqual(['pr.fetchHeader', 'pr.fetchHeader']);
    expect((await advanceStackMerge(unknown, gitHub({ 'pr.fetchHeader': () => header({ state: 'MERGED' }) }), START + 60_000)).step).toEqual({ kind: 'merged' });
  });

  // GitHub's refusals while it is not ready yet, in its words (offstreetparking/core, 2026-11-25; cli/cli#8092).
  it.each(['Another stack operation is in progress. Please try again.', 'Base branch was modified. Review and try the merge again.'])(
    'sends a merge GitHub refused as not ready yet again at the next step, as never sent, saying why, and is merged once GitHub takes it: %s',
    async (refusal) => {
      let state: PrStages['header']['state'] = 'OPEN';
      let refusals = 1;
      const github = gitHub({
        'pr.fetchHeader': () => header({ state }),
        'pr.merge': () => {
          if (refusals-- > 0) throw new Error(refusal);
          state = 'MERGED';
        },
      });
      const refused = await advanceStackMerge(merge({ heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'merging', sentAt: null } }), github, START);
      expect(refused.step).toEqual({ kind: 'merging', sentAt: null, notReadySince: START });
      expect(refused.trouble).toBe(refusal);
      const next = await advanceStackMerge(refused, github, START + 30_000);
      expect(next).toMatchObject({ trouble: null, step: { kind: 'merged' } });
      expect(github.asked.map(([method]) => method)).toEqual(['pr.fetchHeader', 'pr.merge', 'pr.fetchHeader', 'pr.merge', 'pr.fetchHeader']);
    },
  );

  it("stops on a merge GitHub is still not ready for 10 minutes after its first refusal, and on any other refusal at once, in GitHub's words", async () => {
    const refusing = (refusal: string) =>
      gitHub({
        'pr.fetchHeader': () => header(),
        'pr.merge': () => {
          throw new Error(refusal);
        },
      });
    const baseMoved = 'Base branch was modified. Review and try the merge again.';
    const notReady = merge({ heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'merging', sentAt: null, notReadySince: START } });
    expect((await advanceStackMerge(notReady, refusing(baseMoved), START + 9 * 60_000)).step).toEqual({ kind: 'merging', sentAt: null, notReadySince: START });
    expect((await advanceStackMerge(notReady, refusing(baseMoved), START + 10 * 60_000)).step).toEqual({ kind: 'stopped', reason: baseMoved });
    // The head moved (GitHub's words and CarbonLayer's own check before it sends) and conflicts need the reader.
    for (const refusal of [
      'Head branch was modified. Review and try the merge again.',
      'New commits were pushed since this page loaded. Reload and review them before merging.',
      'This branch has conflicts that must be resolved',
    ]) {
      expect((await advanceStackMerge(notReady, refusing(refusal), START + 60_000)).step).toEqual({ kind: 'stopped', reason: refusal });
    }
  });

  describe('merging when ready', () => {
    it('keeps waiting through a failing check and new commits, then merges from the PR at the top with the heads it saw last and the commit GitHub proposes', async () => {
      let readiness: StackReadiness = stack({ 41: [check('build', 'FAILURE'), check('lint', 'SUCCESS')] });
      let state: PrStages['header']['state'] = 'OPEN';
      const github = gitHub({
        'pr.fetchStackReadiness': () => readiness,
        'pr.fetchHeader': () => header({ state, headOid: 'h42-pushed' }),
        'pr.merge': () => {
          state = 'MERGED';
        },
      });
      // Armed on a head the stack has since moved on from: no matter.
      const failing = await advanceStackMerge(merge({ whenReady: true, expectedHeadOid: 'older', rebaseFirst: false }), github, START);
      expect(failing.step).toEqual({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 3, required: 4, optionalRunning: 0 }, lookedAt: START, unchangedSince: START });
      const stillFailing = stack({ 41: [check('build', 'FAILURE'), check('lint', 'SUCCESS')] });
      readiness = { ...stillFailing, prs: stillFailing.prs.map((pr) => (pr.number === 42 ? { ...pr, headOid: 'h42-pushed' } : pr)) };
      const pushed = await advanceStackMerge(failing, github, START + 30_000);
      expect(pushed.step).toEqual({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 3, required: 4, optionalRunning: 0 }, lookedAt: START + 30_000, unchangedSince: START + 30_000 });
      expect(pushed.heads).toEqual({ '41': 'h41', '42': 'h42-pushed' });
      readiness = { ...stack(), prs: stack().prs.map((pr) => (pr.number === 42 ? { ...pr, headOid: 'h42-pushed' } : pr)) };
      const ready = await advanceStackMerge(pushed, github, START + 60_000);
      expect(ready.step).toEqual({ kind: 'merging', sentAt: null });
      expect((await advanceStackMerge(ready, github, START + 60_000)).step).toEqual({ kind: 'merged' });
      expect(github.asked.filter(([method]) => method === 'pr.merge')).toEqual([['pr.merge', { prId: 'PR_42', method: 'SQUASH', expectedHeadOid: 'h42-pushed' }]]);
    });

    it('keeps waiting for missing reviews, with no time cap', async () => {
      const blocked = gitHub({ 'pr.fetchStackReadiness': () => stack({}, { 42: { status: 'NOT_READY', mergeState: 'BLOCKED' } }) });
      const waiting = merge({ whenReady: true, rebaseFirst: false, step: { kind: 'waiting', for: null } });
      expect((await advanceStackMerge(waiting, blocked, START + 7 * 24 * HOUR)).step).toMatchObject({ kind: 'waiting', for: { kind: 'github', number: 42, status: 'NOT_READY' } });
    });

    it('rebases a stack GitHub says must be rebased, waits for the checks of the new heads, then merges them', async () => {
      let readiness: StackReadiness = { ...stack(), stackSection: { kind: 'rebase-required', baseRefName: 'main', viewerCanRebase: true } };
      let state: PrStages['header']['state'] = 'OPEN';
      const github = gitHub({
        'pr.fetchStackReadiness': () => readiness,
        'pr.fetchHeader': () => header({ state, headOid: 'h42-rebased' }),
        'pr.rebaseStack': () => ({ complete: true }),
        'pr.merge': () => {
          state = 'MERGED';
        },
      });
      const rebasing = await advanceStackMerge(merge({ whenReady: true, rebaseFirst: false, heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'waiting', for: null } }), github, START);
      expect(rebasing.step).toEqual({ kind: 'rebasing', sent: false });
      const rebased = await advanceStackMerge(rebasing, github, START);
      expect(rebased.step).toEqual({ kind: 'waiting', for: null });
      // GitHub force-pushed every branch: new heads, their checks running again.
      const running = stack({ 41: [check('build', 'PENDING'), check('lint', 'PENDING')], 42: [check('build', 'PENDING'), check('test', 'PENDING')] });
      readiness = { ...running, prs: running.prs.map((pr) => ({ ...pr, headOid: `${pr.headOid}-rebased` })) };
      const checks = await advanceStackMerge(rebased, github, START + 30_000);
      expect(checks.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 0, required: 4, optionalRunning: 0 } });
      expect(checks.heads).toEqual({ '41': 'h41-rebased', '42': 'h42-rebased' });
      readiness = { ...stack(), prs: stack().prs.map((pr) => ({ ...pr, headOid: `${pr.headOid}-rebased` })) };
      const ready = await advanceStackMerge(checks, github, START + 60_000);
      expect(ready.step).toEqual({ kind: 'merging', sentAt: null });
      expect((await advanceStackMerge(ready, github, START + 60_000)).step).toEqual({ kind: 'merged' });
      expect(github.asked.filter(([method]) => method === 'pr.rebaseStack' || method === 'pr.merge')).toEqual([
        ['pr.rebaseStack', { prId: 'PR_42' }],
        ['pr.merge', { prId: 'PR_42', method: 'SQUASH', expectedHeadOid: 'h42-rebased' }],
      ]);
    });

    it("after its rebase, waits for the checks the heads before had to show up on the new heads and finish, then merges", async () => {
      const withAnalyze = (head: string, analyze: CheckRunSummary[]): StackReadiness => {
        const checks = stack({ 42: [check('build', 'SUCCESS'), check('test', 'SUCCESS'), ...analyze] });
        return { ...checks, prs: checks.prs.map((pr) => ({ ...pr, headOid: `${pr.headOid}${head}` })) };
      };
      let readiness: StackReadiness = { ...withAnalyze('', [check('Analyze', 'SUCCESS')]), stackSection: { kind: 'rebase-required', baseRefName: 'main', viewerCanRebase: true } };
      const github = gitHub({ 'pr.fetchStackReadiness': () => readiness, 'pr.fetchHeader': () => header({ headOid: 'h42-rebased' }), 'pr.rebaseStack': () => ({ complete: true }) });
      const rebasing = await advanceStackMerge(merge({ whenReady: true, rebaseFirst: false, step: { kind: 'waiting', for: null } }), github, START);
      const rebased = await advanceStackMerge(rebasing, github, START);
      // The pipeline that runs Analyze has not heard of the new heads yet.
      readiness = withAnalyze('-rebased', []);
      const starting = await advanceStackMerge(rebased, github, START + 30_000);
      expect(starting.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 4, required: 4, optionalRunning: 0, notStarted: 1 } });
      readiness = withAnalyze('-rebased', [check('Analyze', 'PENDING')]);
      const running = await advanceStackMerge(starting, github, START + 60_000);
      expect(running.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 4, required: 4, optionalRunning: 1 } });
      readiness = withAnalyze('-rebased', [check('Analyze', 'SUCCESS')]);
      expect((await advanceStackMerge(running, github, START + 90_000)).step).toEqual({ kind: 'merging', sentAt: null });
    });

    it('gives up on a check the head before had after 10 minutes, as a workflow that skips the new head never shows up', async () => {
      let readiness: StackReadiness = stack({ 42: [check('build', 'SUCCESS'), check('test', 'SUCCESS'), check('e2e (portal)', 'SUCCESS')] }, { 42: { status: 'NOT_READY', mergeState: 'BLOCKED' } });
      const github = gitHub({ 'pr.fetchStackReadiness': () => readiness });
      const blocked = await advanceStackMerge(merge({ whenReady: true, rebaseFirst: false, step: { kind: 'waiting', for: null } }), github, START);
      // Pushed to: the new head of #42 runs no e2e.
      const pushed = stack();
      readiness = { ...pushed, prs: pushed.prs.map((pr) => (pr.number === 42 ? { ...pr, headOid: 'h42-pushed' } : pr)) };
      const waiting = await advanceStackMerge(blocked, github, START + 5 * 60_000);
      expect(waiting.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', notStarted: 1 } });
      expect((await advanceStackMerge(waiting, github, START + 14 * 60_000)).step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', notStarted: 1 } });
      expect((await advanceStackMerge(waiting, github, START + 15 * 60_000)).step).toEqual({ kind: 'merging', sentAt: null });
    });

    it('rebases, at its next look, a stack an earlier build left waiting to be rebased', async () => {
      const diverged = gitHub({ 'pr.fetchStackReadiness': () => ({ ...stack(), stackSection: { kind: 'rebase-required', baseRefName: 'main', viewerCanRebase: true } }) });
      const left = merge({ whenReady: true, rebaseFirst: false, heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'waiting', for: { kind: 'stack-rebase' }, lookedAt: START, unchangedSince: START } });
      expect((await advanceStackMerge(left, diverged, START + 30_000)).step).toEqual({ kind: 'rebasing', sent: false });
    });

    it('stops on a rebase GitHub stopped, in its words', async () => {
      const conflicted = gitHub({
        'pr.fetchHeader': () => header(),
        'pr.rebaseStack': () => {
          throw new Error('Rebasing was stopped due to merge conflicts. Resolve the merge conflicts in pull request #41, then try to rebase this stack again.');
        },
      });
      const rebasing = merge({ whenReady: true, rebaseFirst: false, step: { kind: 'rebasing', sent: false } });
      expect((await advanceStackMerge(rebasing, conflicted, START)).step).toEqual({
        kind: 'stopped',
        reason: 'Rebasing was stopped due to merge conflicts. Resolve the merge conflicts in pull request #41, then try to rebase this stack again.',
      });
    });

    it('keeps rebasing when GitHub could not be asked, saying why, and follows a rebase that may have reached GitHub', async () => {
      const rebasing = merge({ whenReady: true, rebaseFirst: false, step: { kind: 'rebasing', sent: false } });
      const unreachable = gitHub({
        'pr.fetchHeader': () => header(),
        'pr.rebaseStack': () => {
          throw new UnansweredRequest('No github.com tab could ask GitHub; CarbonLayer tries again in a moment', false);
        },
      });
      expect(await advanceStackMerge(rebasing, unreachable, START)).toEqual({ ...rebasing, trouble: 'No github.com tab could ask GitHub; CarbonLayer tries again in a moment' });
      const lost = gitHub({
        'pr.fetchHeader': () => header(),
        'pr.rebaseStack': () => {
          throw new UnansweredRequest('The github.com tab went away before GitHub answered pr.rebaseStack', true);
        },
      });
      expect(await advanceStackMerge(rebasing, lost, START)).toEqual({ ...rebasing, trouble: 'The github.com tab went away before GitHub answered pr.rebaseStack', step: { kind: 'rebasing', sent: true } });
    });

    it('stops on a closed PR and a merge GitHub refused, in its words', async () => {
      const waiting = merge({ whenReady: true, rebaseFirst: false, step: { kind: 'waiting', for: null } });
      const closed = gitHub({ 'pr.fetchStackReadiness': () => ({ ...stack(), prs: stack().prs.map((pr) => (pr.number === 41 ? { ...pr, state: 'CLOSED' } : pr)) }) });
      expect((await advanceStackMerge(waiting, closed, START)).step).toEqual({ kind: 'stopped', reason: '#41 was closed meanwhile.' });
      const refused = gitHub({
        'pr.fetchHeader': () => header(),
        'pr.merge': () => {
          throw new Error('Pull request is not mergeable');
        },
      });
      const merging = merge({ whenReady: true, rebaseFirst: false, heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'merging', sentAt: null } });
      expect((await advanceStackMerge(merging, refused, START)).step).toEqual({ kind: 'stopped', reason: 'Pull request is not mergeable' });
    });

    it("keeps waiting through conflicts, in GitHub's words, and merges once they are resolved", async () => {
      let readiness: StackReadiness = { ...stack(), stackSection: { kind: 'conflicts', baseRefName: 'main', viewerCanRebase: false } };
      const github = gitHub({ 'pr.fetchStackReadiness': () => readiness });
      const waiting = await advanceStackMerge(merge({ whenReady: true, rebaseFirst: false, step: { kind: 'waiting', for: null } }), github, START + 7 * 24 * HOUR);
      expect(waiting.step).toMatchObject({ kind: 'waiting', for: { kind: 'conflicts', reason: 'This stack has conflicts that must be resolved' } });
      readiness = stack();
      expect((await advanceStackMerge(waiting, github, START + 7 * 24 * HOUR + 30_000)).step).toEqual({ kind: 'merging', sentAt: null });
    });

    it('waits for a draft to be marked ready for review, then merges it', async () => {
      let readiness: StackReadiness = stack({}, { 42: { status: 'DRAFT', mergeState: null } });
      let state: PrStages['header']['state'] = 'OPEN';
      const github = gitHub({
        'pr.fetchStackReadiness': () => readiness,
        'pr.fetchHeader': () => header({ state }),
        'pr.merge': () => {
          state = 'MERGED';
        },
      });
      const draft = await advanceStackMerge(merge({ whenReady: true, rebaseFirst: false }), github, START);
      expect(draft.step).toMatchObject({ kind: 'waiting', for: { kind: 'github', number: 42, status: 'DRAFT' } });
      readiness = stack();
      const ready = await advanceStackMerge(draft, github, START + 30_000);
      expect(ready.step).toEqual({ kind: 'merging', sentAt: null });
      expect((await advanceStackMerge(ready, github, START + 30_000)).step).toEqual({ kind: 'merged' });
    });

    it('merges a PR alone through `pr.merge` once its checks pass and GitHub says it can merge', async () => {
      const alone = (checks: CheckRunSummary[], status: string): StackReadiness => ({
        mergeStatus: status === 'READY' ? 'CLEAN' : 'BLOCKED',
        stackSection: null,
        prs: [{ number: 50, state: 'OPEN', baseRefName: 'main', headOid: 'h50', ci: { state: 'SUCCESS', checks, counts: { success: checks.length, failure: 0, pending: 0, other: 0 } }, requiredCheckNames: ['build'], verdict: { status, mergeState: null } }],
      });
      let readiness = alone([check('build', 'PENDING')], 'BLOCKED');
      let state: PrStages['header']['state'] = 'OPEN';
      const github = gitHub({
        'pr.fetchStackReadiness': () => readiness,
        'pr.fetchHeader': () => header({ id: 'PR_50', number: 50, state, headOid: 'h50', nativeStack: null, stackSource: 'none' }),
        'pr.merge': () => {
          state = 'MERGED';
        },
      });
      const armed = merge({ number: 50, prs: [{ number: 50, title: 'Fix the receipt footer' }], expectedHeadOid: 'h50', whenReady: true, rebaseFirst: false });
      const waiting = await advanceStackMerge(armed, github, START);
      expect(waiting.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 0, required: 1, optionalRunning: 0 } });
      readiness = alone([check('build', 'SUCCESS')], 'READY');
      const ready = await advanceStackMerge(waiting, github, START + 30_000);
      expect(ready.step).toEqual({ kind: 'merging', sentAt: null });
      expect((await advanceStackMerge(ready, github, START + 30_000)).step).toEqual({ kind: 'merged' });
      expect(github.asked.filter(([method]) => method !== 'pr.fetchHeader')).toEqual([
        ['pr.fetchStackReadiness', { repo: REPO, number: 50, prs: [50] }],
        ['pr.fetchStackReadiness', { repo: REPO, number: 50, prs: [50] }],
        ['pr.merge', { prId: 'PR_50', method: 'SQUASH', expectedHeadOid: 'h50' }],
      ]);
    });

    it('looks at the stack again when a merge was refused because its PR was pushed to after it looked', async () => {
      let headOid = 'h42';
      const github = gitHub({
        'pr.fetchHeader': () => header({ headOid }),
        'pr.merge': () => {
          headOid = 'h42-pushed';
          throw new Error('New commits were pushed since this page loaded. Reload and review them before merging.');
        },
      });
      const merging = merge({ whenReady: true, rebaseFirst: false, heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'merging', sentAt: null } });
      expect((await advanceStackMerge(merging, github, START)).step).toEqual({ kind: 'waiting', for: null });
    });

    it('sends a merge GitHub refused as not ready yet again at the next step, its PR not pushed to', async () => {
      const github = gitHub({
        'pr.fetchHeader': () => header(),
        'pr.merge': () => {
          throw new Error('Another stack operation is in progress. Please try again.');
        },
      });
      const merging = merge({ whenReady: true, rebaseFirst: false, heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'merging', sentAt: null } });
      expect(await advanceStackMerge(merging, github, START)).toMatchObject({
        trouble: 'Another stack operation is in progress. Please try again.',
        step: { kind: 'merging', sentAt: null, notReadySince: START },
      });
    });

    it('looks again after a quarter of the time the stack has waited unchanged, every 30 s at first and every 5 minutes at most', async () => {
      const github = gitHub({ 'pr.fetchStackReadiness': () => stack({}, { 42: { status: 'NOT_READY', mergeState: 'BLOCKED' } }) });
      const looked = (waited: number) =>
        merge({ whenReady: true, rebaseFirst: false, heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'waiting', for: { kind: 'github', number: 42, status: 'NOT_READY' }, lookedAt: START + waited, unchangedSince: START } });
      const lookAfter = async (waited: number, after: number) => {
        const before = looked(waited);
        return (await advanceStackMerge(before, github, START + waited + after)) !== before;
      };
      // A minute unchanged: every 30 s, the alarm's own pace, give or take its 5 s.
      expect([await lookAfter(60_000, 20_000), await lookAfter(60_000, 26_000), await lookAfter(60_000, 30_000)]).toEqual([false, true, true]);
      // Eight minutes: every 2 minutes.
      expect([await lookAfter(8 * 60_000, 60_000), await lookAfter(8 * 60_000, 2 * 60_000)]).toEqual([false, true]);
      // A day: every 5 minutes.
      expect([await lookAfter(24 * HOUR, 4 * 60_000), await lookAfter(24 * HOUR, 5 * 60_000)]).toEqual([false, true]);
      // One not due asks GitHub nothing.
      const asked = github.asked.length;
      await lookAfter(24 * HOUR, 60_000);
      expect(github.asked.length).toBe(asked);
    });

    it('counts the wait as unchanged while the stack waits for the same thing at the same heads, and from the last change otherwise', async () => {
      let readiness = stack({}, { 42: { status: 'NOT_READY', mergeState: 'BLOCKED' } });
      const github = gitHub({ 'pr.fetchStackReadiness': () => readiness });
      const waiting = merge({ whenReady: true, rebaseFirst: false, heads: { '41': 'h41', '42': 'h42' }, step: { kind: 'waiting', for: { kind: 'github', number: 42, status: 'NOT_READY' }, lookedAt: START + HOUR, unchangedSince: START } });
      const same = await advanceStackMerge(waiting, github, START + HOUR + 5 * 60_000);
      expect(same.step).toMatchObject({ lookedAt: START + HOUR + 5 * 60_000, unchangedSince: START });
      readiness = stack({}, { 41: { status: 'NOT_READY', mergeState: 'BLOCKED' } });
      expect((await advanceStackMerge(same, github, START + 2 * HOUR)).step).toMatchObject({ for: { kind: 'github', number: 41 }, unchangedSince: START + 2 * HOUR });
      const blocked = stack({}, { 42: { status: 'NOT_READY', mergeState: 'BLOCKED' } });
      readiness = { ...blocked, prs: blocked.prs.map((pr) => (pr.number === 41 ? { ...pr, headOid: 'h41-pushed' } : pr)) };
      expect((await advanceStackMerge(same, github, START + 2 * HOUR)).step).toMatchObject({ for: { kind: 'github', number: 42 }, unchangedSince: START + 2 * HOUR });
    });

    describe('one PR at a time, in a stack GitHub does not know', () => {
      /** Merging when ready #50 up to #51 or #52, one at a time into main. */
      const armed = (upTo: 51 | 52, changes: Partial<StackMerge> = {}) =>
        merge({ number: upTo, prs: LINE_PRS.filter(({ number }) => number <= upTo), expectedHeadOid: `h${upTo}`, whenReady: true, rebaseFirst: false, oneAtATime: true, ...changes });
      /**
       * GitHub for #50–#52: the stack as `readiness` says for the PRs asked, each PR's header, and a merge that adds the PR
       * to `merged`.
       */
      const lineOnGitHub = (readiness: (prs: number[]) => StackReadiness, merged: number[]) =>
        gitHub({
          'pr.fetchStackReadiness': ({ prs }) => readiness(prs),
          'pr.fetchHeader': ({ number }) => header({ id: `PR_${number}`, number, headOid: `h${number}`, state: merged.includes(number) ? 'MERGED' : 'OPEN', nativeStack: null, stackSource: 'graphite-comment' }),
          'pr.merge': ({ prId }) => {
            merged.push(Number(prId.replace('PR_', '')));
          },
        });
      const mergesAsked = (github: ReturnType<typeof lineOnGitHub>) => github.asked.filter(([method]) => method === 'pr.merge');

      it('merges the lowest PR once its checks pass, then waits for GitHub to move the next onto the trunk and for its checks, and merges it', async () => {
        const merged: number[] = [];
        let readiness = line([50, 51], { 50: { checks: [check('build', 'PENDING')] } });
        const github = lineOnGitHub(() => readiness, merged);
        const checks50 = await advanceStackMerge(armed(51), github, START);
        expect(checks50.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 0, required: 1, number: 50 } });
        expect(mergesAsked(github)).toEqual([]);
        readiness = line([50, 51]);
        const merging50 = await advanceStackMerge(checks50, github, START + 30_000);
        expect(merging50.step).toEqual({ kind: 'merging', sentAt: null, number: 50 });
        const merged50 = await advanceStackMerge(merging50, github, START + 30_000);
        expect(merged50.step).toEqual({ kind: 'waiting', for: null });
        expect(merged).toEqual([50]);
        // GitHub has not moved #51 onto main yet: it waits, merging nothing and changing no base.
        readiness = line([50, 51], { 50: { state: 'MERGED' } });
        const notMoved = await advanceStackMerge(merged50, github, START + 60_000);
        expect(notMoved.step).toMatchObject({ kind: 'waiting', for: { kind: 'retarget', number: 51 } });
        const stillNotMoved = await advanceStackMerge(notMoved, github, START + 90_000);
        expect(stillNotMoved.step).toMatchObject({ kind: 'waiting', for: { kind: 'retarget', number: 51 } });
        // Moved, its checks run again on main.
        readiness = line([50, 51], { 50: { state: 'MERGED' }, 51: { baseRefName: 'main', checks: [check('build', 'PENDING')] } });
        const checks51 = await advanceStackMerge(stillNotMoved, github, START + 120_000);
        expect(checks51.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 0, required: 1, number: 51 } });
        readiness = line([50, 51], { 50: { state: 'MERGED' }, 51: { baseRefName: 'main' } });
        const merging51 = await advanceStackMerge(checks51, github, START + 150_000);
        expect(merging51.step).toEqual({ kind: 'merging', sentAt: null, number: 51 });
        expect((await advanceStackMerge(merging51, github, START + 150_000)).step).toEqual({ kind: 'merged' });
        expect(mergesAsked(github)).toEqual([
          ['pr.merge', { prId: 'PR_50', method: 'SQUASH', expectedHeadOid: 'h50' }],
          ['pr.merge', { prId: 'PR_51', method: 'SQUASH', expectedHeadOid: 'h51' }],
        ]);
        expect(github.asked.map(([method]) => method)).not.toContain('pr.setAutoMerge');
      });

      it('merges three PRs bottom first, each once GitHub has moved it onto the trunk, and is done once the top one merged', async () => {
        const merged: number[] = [];
        // GitHub moves the PR above a merged one onto main at once, as it does once the merged branch is deleted.
        const github = lineOnGitHub(() => {
          const changes: LineChanges = {};
          for (const number of merged) {
            changes[number + 1] = { baseRefName: 'main' };
            changes[number] = { state: 'MERGED' };
          }
          return line([50, 51, 52], changes);
        }, merged);
        const steps: string[] = [];
        let next = armed(52);
        for (let look = 0; isUnderWay(next) && look < 20; look += 1) {
          next = await advanceStackMerge(next, github, START + look * 30_000);
          steps.push(next.step.kind === 'merging' ? `merging #${next.step.number}` : next.step.kind);
        }
        expect(steps).toEqual(['merging #50', 'waiting', 'merging #51', 'waiting', 'merging #52', 'merged']);
        expect(mergesAsked(github).map(([, args]) => args)).toEqual([
          { prId: 'PR_50', method: 'SQUASH', expectedHeadOid: 'h50' },
          { prId: 'PR_51', method: 'SQUASH', expectedHeadOid: 'h51' },
          { prId: 'PR_52', method: 'SQUASH', expectedHeadOid: 'h52' },
        ]);
      });

      it('skips a PR below that merged meanwhile, and looks at the stack again, rather than end, once a PR below merged', async () => {
        const github = lineOnGitHub(() => line([50, 51, 52], { 50: { state: 'MERGED' }, 51: { baseRefName: 'main' } }), [50]);
        expect((await advanceStackMerge(armed(52), github, START)).step).toEqual({ kind: 'merging', sentAt: null, number: 51 });
        // A merge of #50 whose answer was lost, found merged.
        expect((await advanceStackMerge(armed(52, { step: { kind: 'merging', sentAt: START, number: 50 } }), github, START + 30_000)).step).toEqual({ kind: 'waiting', for: null });
      });

      describe('each PR its own merge', () => {
        /** #50 on main and #51 above it as GitHub has them: #50 merged once in `merged`, #51 on main once `moved`. */
        const onGitHub = (merged: number[], state: { moved: boolean; checks51?: CheckRunSummary[]; checks50?: CheckRunSummary[] }) =>
          lineOnGitHub((prs) => {
            const changes: LineChanges = {
              50: { ...(merged.includes(50) && { state: 'MERGED' }), ...(state.checks50 && { checks: state.checks50 }) },
              51: { ...(state.moved && { baseRefName: 'main' }), ...(state.checks51 && { checks: state.checks51 }) },
            };
            const whole = line([50, 51], changes);
            return { ...whole, prs: whole.prs.filter((pr) => prs.includes(pr.number)) };
          }, merged);
        /** "Merge when ready" for #50 alone, on main, as a PR alone has it where GitHub's auto-merge refused it. */
        const alone50 = merge({ id: 'm-50', number: 50, prs: LINE_PRS.slice(0, 1), expectedHeadOid: 'h50', whenReady: true, rebaseFirst: false });
        /** "Merge when ready" for #51 alone, armed from its own page (or, without `expectedHeadOid`, from a PR above it). */
        const alone51 = (changes: Partial<StackMerge> = {}) =>
          merge({ id: 'm-51', number: 51, prs: LINE_PRS.slice(1, 2), expectedHeadOid: 'h51', whenReady: true, rebaseFirst: false, oneAtATime: true, ...changes });

        it('merges this PR and the one below it, each armed alone, bottom first: the upper once GitHub has moved it onto the trunk', async () => {
          const merged: number[] = [];
          const state: { moved: boolean; checks50?: CheckRunSummary[]; checks51?: CheckRunSummary[] } = { moved: false, checks50: [check('build', 'PENDING')] };
          const github = onGitHub(merged, state);
          let lower = await advanceStackMerge(alone50, github, START);
          let upper = await advanceStackMerge(alone51(), github, START);
          expect(lower.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 0, required: 1 } });
          expect(upper.step).toMatchObject({ kind: 'waiting', for: { kind: 'retarget', number: 51 } });
          state.checks50 = undefined;
          lower = await advanceStackMerge(lower, github, START + 30_000);
          expect(lower.step).toEqual({ kind: 'merging', sentAt: null });
          expect((await advanceStackMerge(lower, github, START + 30_000)).step).toEqual({ kind: 'merged' });
          // #50 merged, GitHub has not moved #51 onto main yet: it waits, merging nothing.
          upper = await advanceStackMerge(upper, github, START + 60_000);
          expect(upper.step).toMatchObject({ kind: 'waiting', for: { kind: 'retarget', number: 51 } });
          state.moved = true;
          state.checks51 = [check('build', 'PENDING')];
          upper = await advanceStackMerge(upper, github, START + 90_000);
          expect(upper.step).toMatchObject({ kind: 'waiting', for: { kind: 'checks', requiredPassed: 0, required: 1, number: 51 } });
          state.checks51 = undefined;
          upper = await advanceStackMerge(upper, github, START + 120_000);
          expect(upper.step).toEqual({ kind: 'merging', sentAt: null, number: 51 });
          expect((await advanceStackMerge(upper, github, START + 120_000)).step).toEqual({ kind: 'merged' });
          expect(mergesAsked(github).map(([, args]) => args)).toEqual([
            { prId: 'PR_50', method: 'SQUASH', expectedHeadOid: 'h50' },
            { prId: 'PR_51', method: 'SQUASH', expectedHeadOid: 'h51' },
          ]);
        });

        it('waits, merging nothing, for the open PR below a PR armed alone to merge by other means and GitHub to move it onto the trunk', async () => {
          const merged: number[] = [];
          const state = { moved: false };
          const github = onGitHub(merged, state);
          let upper = alone51({ expectedHeadOid: undefined });
          for (const look of [0, 1, 2]) {
            upper = await advanceStackMerge(upper, github, START + look * HOUR);
            expect(upper.step).toMatchObject({ kind: 'waiting', for: { kind: 'retarget', number: 51 } });
          }
          expect(github.asked.filter(([method]) => method === 'pr.fetchStackReadiness').map(([, args]) => args)).toEqual(Array(3).fill({ repo: REPO, number: 51, prs: [51] }));
          // Merged on GitHub, by its author, say; then moved onto main.
          merged.push(50);
          state.moved = true;
          upper = await advanceStackMerge(upper, github, START + 3 * HOUR);
          expect(upper.step).toEqual({ kind: 'merging', sentAt: null, number: 51 });
          // Armed from the page of a PR above it, it merges the head it last looked at.
          expect(upper.heads).toEqual({ 51: 'h51' });
          expect((await advanceStackMerge(upper, github, START + 3 * HOUR)).step).toEqual({ kind: 'merged' });
          expect(mergesAsked(github)).toEqual([['pr.merge', { prId: 'PR_51', method: 'SQUASH', expectedHeadOid: 'h51' }]]);
        });

        it('looks at its PR again before merging where it has no head to merge, armed from a PR above it before its first look', async () => {
          const github = onGitHub([50], { moved: true });
          const merging = alone51({ expectedHeadOid: undefined, step: { kind: 'merging', sentAt: null, number: 51 } });
          expect((await advanceStackMerge(merging, github, START)).step).toEqual({ kind: 'waiting', for: null });
          expect(mergesAsked(github)).toEqual([]);
        });

        it("merges a native stack's PR armed alone through `pr.merge` (GitHub's stack merge of it alone) once the PRs below it merged and it is on the trunk", async () => {
          let readiness: StackReadiness = { ...stack(), prs: stack().prs.filter((pr) => pr.number === 42) };
          const merged: number[] = [];
          const github = gitHub({
            'pr.fetchStackReadiness': () => readiness,
            'pr.fetchHeader': ({ number }) => header({ id: `PR_${number}`, number, headOid: `h${number}`, state: merged.includes(number) ? 'MERGED' : 'OPEN' }),
            'pr.merge': () => {
              merged.push(42);
            },
          });
          let alone = merge({ number: 42, prs: merge().prs.slice(1), whenReady: true, rebaseFirst: false, oneAtATime: true });
          alone = await advanceStackMerge(alone, github, START);
          expect(alone.step).toMatchObject({ kind: 'waiting', for: { kind: 'retarget', number: 42 } });
          // #41 merged by GitHub's stack auto-merge from it, say, and GitHub moved #42 onto main: #42 is the lowest open PR.
          readiness = { ...readiness, prs: readiness.prs.map((pr) => ({ ...pr, baseRefName: 'main' })) };
          alone = await advanceStackMerge(alone, github, START + 30_000);
          expect(alone.step).toEqual({ kind: 'merging', sentAt: null, number: 42 });
          expect((await advanceStackMerge(alone, github, START + 30_000)).step).toEqual({ kind: 'merged' });
          expect(github.asked.filter(([method]) => method === 'pr.merge')).toEqual([['pr.merge', { prId: 'PR_42', method: 'SQUASH', expectedHeadOid: 'h42' }]]);
        });
      });

      it('merges as one, from the top, a merge an earlier build stored, which does not merge one at a time', async () => {
        const github = lineOnGitHub(() => line([50, 51]), []);
        const older = merge({ number: 51, prs: LINE_PRS.slice(0, 2), expectedHeadOid: 'h51', whenReady: true, rebaseFirst: false });
        const merging = await advanceStackMerge(older, github, START);
        expect(merging.step).toEqual({ kind: 'merging', sentAt: null });
        expect((await advanceStackMerge(merging, github, START)).step).toEqual({ kind: 'merged' });
        expect(mergesAsked(github)).toEqual([['pr.merge', { prId: 'PR_51', method: 'SQUASH', expectedHeadOid: 'h51' }]]);
      });
    });
  });

  it('leaves a merge that ended as it is', async () => {
    const github = gitHub({});
    const stopped = merge({ step: { kind: 'stopped', reason: 'Cancelled' } });
    expect(await advanceStackMerge(stopped, github, START + 7 * HOUR)).toBe(stopped);
    expect(github.asked).toEqual([]);
    expect([isUnderWay(stopped), isUnderWay(merge({ step: { kind: 'merged' } })), isUnderWay(merge())]).toEqual([false, false, true]);
  });
});

describe('mergeWhenReady', () => {
  const STACK = { repo: REPO, number: 42, prs: merge().prs, trunk: 'main', method: 'MERGE', expectedHeadOid: 'h42' } as const;
  // GitHub's refusal while it finishes another stack operation, in its words on offstreetparking/core, 2026-11-25.
  const BUSY = 'Another stack operation is in progress. Please try again.';
  afterEach(() => {
    vi.useRealTimers();
  });
  /** The page's data source as far as "Merge when ready" goes: GitHub's answer to auto-merge, and the stack merges started. */
  const source = (setAutoMerge: () => Promise<void>) => {
    const started: StackMergeRequest[] = [];
    const asked: Array<[string, boolean, string]> = [];
    return {
      started,
      asked,
      setAutoMerge: async (prId: string, enabled: boolean, method: string) => {
        asked.push([prId, enabled, method]);
        await setAutoMerge();
      },
      startStackMerge: async (request: StackMergeRequest) => {
        started.push(request);
      },
    };
  };

  it("leaves the stack to GitHub's auto-merge once GitHub accepts it", async () => {
    const page = source(async () => {});
    expect(await mergeWhenReady('PR_42', STACK, page)).toBe('github');
    expect(page.asked).toEqual([['PR_42', true, 'MERGE']]);
    expect(page.started).toEqual([]);
  });

  it("merges the stack itself when ready, by GitHub's merge rules, where GitHub says the repository has no stack auto-merge", async () => {
    for (const refusal of ['Stack auto-merge is not enabled.', 'stack auto-merge is NOT enabled']) {
      const page = source(async () => {
        throw new Error(refusal);
      });
      expect(await mergeWhenReady('PR_42', STACK, page)).toBe('carbonlayer');
      expect(page.started).toEqual([{ ...STACK, ignoreOptionalChecks: true, rebaseFirst: false, whenReady: true }]);
    }
  });

  // GitHub's refusals in its words, other than those that say it is not ready yet (docs/research/github-web-mutations.md,
  // item 4, "Refusals").
  it.each(['Pull request is in clean status', 'Pull request is not in the correct state to enable auto-merge', 'Pull Request is not mergeable'])(
    'merges it itself when ready wherever GitHub will not turn auto-merge on, whatever it answers: %s',
    async (refusal) => {
      const page = source(async () => {
        throw new Error(refusal);
      });
      expect(await mergeWhenReady('PR_42', STACK, page)).toBe('carbonlayer');
      expect(page.asked).toEqual([['PR_42', true, 'MERGE']]);
      expect(page.started).toEqual([{ ...STACK, ignoreOptionalChecks: true, rebaseFirst: false, whenReady: true }]);
    },
  );

  it("merges a PR alone itself, into its base, where GitHub's auto-merge refuses it, and leaves it to GitHub where GitHub takes it", async () => {
    const ALONE: Pick<StackMergeRequest, 'repo' | 'number' | 'prs' | 'trunk' | 'method' | 'expectedHeadOid'> = {
      repo: REPO,
      number: 50,
      prs: [{ number: 50, title: 'Fix the receipt footer' }],
      trunk: 'main',
      method: 'SQUASH',
      expectedHeadOid: 'h50',
    };
    const refused = source(async () => {
      throw new Error('Pull request is in clean status');
    });
    expect(await mergeWhenReady('PR_50', ALONE, refused)).toBe('carbonlayer');
    expect(refused.started).toEqual([{ ...ALONE, ignoreOptionalChecks: true, rebaseFirst: false, whenReady: true }]);
    const taken = source(async () => {});
    expect(await mergeWhenReady('PR_50', ALONE, taken)).toBe('github');
    expect(taken.asked).toEqual([['PR_50', true, 'SQUASH']]);
    expect(taken.started).toEqual([]);
  });

  it('merges a PR off the trunk of a stack GitHub does not know itself, with the PRs below it, one at a time, never asking GitHub to auto-merge it into its base', async () => {
    const ONE_AT_A_TIME: Pick<StackMergeRequest, 'repo' | 'number' | 'prs' | 'trunk' | 'method' | 'expectedHeadOid' | 'oneAtATime'> = {
      repo: REPO,
      number: 52,
      prs: LINE_PRS,
      trunk: 'main',
      method: 'SQUASH',
      expectedHeadOid: 'h52',
      oneAtATime: true,
    };
    const page = source(async () => {});
    expect(await mergeWhenReady('PR_52', ONE_AT_A_TIME, page)).toBe('carbonlayer');
    expect(page.asked).toEqual([]);
    expect(page.started).toEqual([{ ...ONE_AT_A_TIME, ignoreOptionalChecks: true, rebaseFirst: false, whenReady: true }]);
    // Stopped by the reader's next change before it armed: nothing armed.
    const stop = new AbortController();
    const reason = new Error('Turned off');
    stop.abort(reason);
    const stopped = source(async () => {});
    await expect(mergeWhenReady('PR_52', ONE_AT_A_TIME, stopped, { signal: stop.signal })).rejects.toBe(reason);
    expect(stopped.started).toEqual([]);
  });

  it('asks again while GitHub finishes another stack operation, 2 s later, then 1.5 times as long after, saying so once, and leaves the stack to GitHub once it accepts', async () => {
    vi.useFakeTimers();
    const page = source(async () => {
      if (page.asked.length <= 2) throw new Error(BUSY);
    });
    const onBusy = vi.fn();
    const turningOn = mergeWhenReady('PR_42', STACK, page, { onBusy });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(page.asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_001);
    await expect(turningOn).resolves.toBe('github');
    expect(page.asked).toEqual([
      ['PR_42', true, 'MERGE'],
      ['PR_42', true, 'MERGE'],
      ['PR_42', true, 'MERGE'],
    ]);
    expect(onBusy).toHaveBeenCalledTimes(1);
    expect(page.started).toEqual([]);
  });

  it("asks again while GitHub says the base branch was modified, as for another stack operation, saying so once in GitHub's words", async () => {
    vi.useFakeTimers();
    const baseMoved = 'Base branch was modified. Review and try the merge again.';
    const page = source(async () => {
      if (page.asked.length === 1) throw new Error(baseMoved);
    });
    const onBusy = vi.fn();
    const turningOn = mergeWhenReady('PR_42', STACK, page, { onBusy });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(turningOn).resolves.toBe('github');
    expect(page.asked).toHaveLength(2);
    expect(onBusy.mock.calls).toEqual([[baseMoved]]);
  });

  it('merges the stack itself once GitHub has been busy with another stack operation for 3 minutes, asking every 15 s at most until then', async () => {
    vi.useFakeTimers();
    const page = source(async () => {
      throw new Error(BUSY);
    });
    const turningOn = mergeWhenReady('PR_42', STACK, page);
    // Asked at 0, 2, 5, 9.5, 16.25 and 26.375 s, then every 15 s: the 16th at 176.375 s.
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(page.asked).toHaveLength(16);
    expect(page.started).toEqual([]);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(turningOn).resolves.toBe('carbonlayer');
    expect(page.asked).toHaveLength(17);
    expect(page.started).toEqual([{ ...STACK, ignoreOptionalChecks: true, rebaseFirst: false, whenReady: true }]);
  });

  it('merges the stack itself where GitHub, done with another stack operation, then says the repository has no stack auto-merge', async () => {
    vi.useFakeTimers();
    const page = source(async () => {
      throw new Error(page.asked.length === 1 ? BUSY : 'Stack auto-merge is not enabled.');
    });
    const turningOn = mergeWhenReady('PR_42', STACK, page);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(turningOn).resolves.toBe('carbonlayer');
    expect(page.asked).toHaveLength(2);
    expect(page.started).toEqual([{ ...STACK, ignoreOptionalChecks: true, rebaseFirst: false, whenReady: true }]);
  });

  it('stops asking when told to while it waits for GitHub to finish another stack operation, rejecting with the reason given, and sends nothing more', async () => {
    vi.useFakeTimers();
    const page = source(async () => {
      throw new Error(BUSY);
    });
    const stop = new AbortController();
    const turningOn = mergeWhenReady('PR_42', STACK, page, { signal: stop.signal });
    await vi.advanceTimersByTimeAsync(1_000);
    const reason = new Error('Turned off');
    stop.abort(reason);
    await expect(turningOn).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.asked).toHaveLength(1);
    expect(page.started).toEqual([]);
  });
});

describe('mergesLeftWithout', () => {
  /** What a merge left without `number` asks for, in short: the PRs, from which, the head expected, one at a time or not. */
  const left = (from: StackMerge, number: number) =>
    mergesLeftWithout(from, number).map(({ prs, number: top, expectedHeadOid, oneAtATime, whenReady }) => ({ prs: prs.map((pr) => pr.number), top, expectedHeadOid, oneAtATime, whenReady }));
  /** One an earlier build armed for #50–#52 from #52, one at a time, which has looked at them. */
  const olderOneAtATime = merge({ number: 52, prs: LINE_PRS, expectedHeadOid: 'h52', whenReady: true, oneAtATime: true, heads: { 50: 'h50', 51: 'h51', 52: 'h52' } });
  /** CarbonLayer's own for a native stack #41–#43 from #43, merged as one, which has looked at them. */
  const native = merge({
    number: 43,
    prs: [...merge().prs, { number: 43, title: 'Show the zone on the receipt' }],
    expectedHeadOid: 'h43',
    whenReady: true,
    heads: { 41: 'h41', 42: 'h42', 43: 'h43' },
  });

  it('merges the other PRs of an older merge one at a time as it did, turned off for its top, the head last seen expected of the new top', () => {
    expect(left(olderOneAtATime, 52)).toEqual([{ prs: [50, 51], top: 51, expectedHeadOid: 'h51', oneAtATime: true, whenReady: true }]);
  });

  it('keeps the PRs above one turned off in the middle of an older merge one at a time, to wait until it has merged by other means', () => {
    expect(left(olderOneAtATime, 51)).toEqual([{ prs: [50, 52], top: 52, expectedHeadOid: 'h52', oneAtATime: true, whenReady: true }]);
  });

  it("keeps a native stack's merge as one for the PRs below the one turned off, from the PR right below it, and merges those above it one at a time", () => {
    expect(left(native, 43)).toEqual([{ prs: [41, 42], top: 42, expectedHeadOid: 'h42', oneAtATime: undefined, whenReady: true }]);
    expect(left(native, 42)).toEqual([
      { prs: [41], top: 41, expectedHeadOid: 'h41', oneAtATime: undefined, whenReady: true },
      { prs: [43], top: 43, expectedHeadOid: 'h43', oneAtATime: true, whenReady: true },
    ]);
    expect(left(native, 41)).toEqual([{ prs: [42, 43], top: 43, expectedHeadOid: 'h43', oneAtATime: true, whenReady: true }]);
  });

  it('expects no head of a new top it has not looked at yet, and keeps the method and options it had', () => {
    const unseen = merge({ number: 52, prs: LINE_PRS, expectedHeadOid: 'h52', whenReady: true, oneAtATime: true, method: 'REBASE', ignoreOptionalChecks: false });
    expect(mergesLeftWithout(unseen, 52)).toEqual([
      { repo: REPO, number: 51, prs: LINE_PRS.slice(0, 2), trunk: 'main', method: 'REBASE', ignoreOptionalChecks: false, rebaseFirst: true, whenReady: true, oneAtATime: true },
    ]);
  });
});

describe('askUntilGitHubIsReady', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  /** A request GitHub refuses with `refusals`, one a send, in order, then takes, answering 'merged'. */
  const request = (...refusals: string[]) => {
    const sent: number[] = [];
    return {
      sent,
      send: async () => {
        sent.push(Date.now());
        const refusal = refusals[sent.length - 1];
        if (refusal !== undefined) throw new Error(refusal);
        return 'merged';
      },
    };
  };

  it.each(['Another stack operation is in progress. Please try again.', 'Base branch was modified. Review and try the merge again.', 'BASE BRANCH WAS MODIFIED'])(
    "sends again while GitHub is not ready yet, 2 s later, then 1.5 times as long after, saying so once in its words, and answers with GitHub's answer: %s",
    async (refusal) => {
      vi.useFakeTimers();
      const merging = request(refusal, refusal);
      const onNotReady = vi.fn();
      const start = Date.now();
      const merged = askUntilGitHubIsReady(merging.send, { giveUpAfter: 2 * 60_000, onNotReady });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(merged).resolves.toBe('merged');
      expect(merging.sent.map((at) => at - start)).toEqual([0, 2_000, 5_000]);
      expect(onNotReady.mock.calls).toEqual([[refusal]]);
    },
  );

  it.each([
    'Head branch was modified. Review and try the merge again.',
    'New commits were pushed since this page loaded. Reload and review them before merging.',
    'Pull Request is not mergeable',
  ])('passes any other refusal on at once, sending once: %s', async (refusal) => {
    const merging = request(refusal);
    const onNotReady = vi.fn();
    await expect(askUntilGitHubIsReady(merging.send, { giveUpAfter: 2 * 60_000, onNotReady })).rejects.toThrow(refusal);
    expect(merging.sent).toHaveLength(1);
    expect(onNotReady).not.toHaveBeenCalled();
  });

  it("gives GitHub's last refusal once it has not been ready for `giveUpAfter`, sending every 15 s at most until then", async () => {
    vi.useFakeTimers();
    const baseMoved = 'Base branch was modified. Review and try the merge again.';
    const merging = request(...Array.from({ length: 20 }, () => baseMoved));
    const refused = expect(askUntilGitHubIsReady(merging.send, { giveUpAfter: 2 * 60_000 })).rejects.toThrow(baseMoved);
    // Sent at 0, 2, 5, 9.5, 16.25 and 26.375 s, then every 15 s: the 12th at 116.375 s, the 13th, refused, at 131.375 s.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(merging.sent).toHaveLength(12);
    await vi.advanceTimersByTimeAsync(15_000);
    await refused;
    expect(merging.sent).toHaveLength(13);
  });
});

describe('what the page and the background send each other and keep', () => {
  it('reads a start and a drop, and refuses a request of another shape, saying what differs', () => {
    const { id, startedAt, heads, step, trouble, ...request } = merge();
    expect(stackMergeMessage.parse({ kind: 'carbonlayer-start-stack-merge', request: { ...request, extra: 1 } })).toEqual({ kind: 'carbonlayer-start-stack-merge', request });
    expect(stackMergeMessage.parse({ kind: 'carbonlayer-drop-stack-merge', id: 'm-1' })).toEqual({ kind: 'carbonlayer-drop-stack-merge', id: 'm-1' });
    expect(() => stackMergeMessage.parse({ kind: 'carbonlayer-start-stack-merge', request: { ...request, method: 'FAST_FORWARD' } })).toThrow(/method/);
    expect(() => stackMergeMessage.parse({ kind: 'carbonlayer-start-stack-merge', request: { ...request, rebaseFirst: undefined } })).toThrow(/rebaseFirst/);
    expect(() => stackMergeMessage.parse({ kind: 'carbonlayer-start-stack-merge', request: { ...request, whenReady: undefined } })).toThrow(/whenReady/);
    expect(stackMergeMessage.safeParse({ kind: 'carbonlayer-merge-everything' }).success).toBe(false);
    expect([id, startedAt, heads, step, trouble]).toEqual(['m-1', START, null, { kind: 'starting' }, null]);
  });

  it('keeps stack merges of the shape this build writes, and refuses others', () => {
    const kept = [
      merge({ step: { kind: 'waiting', for: { kind: 'github', number: 41, status: 'NOT_READY' } } }),
      merge({ whenReady: true, step: { kind: 'waiting', for: { kind: 'stack-rebase' }, lookedAt: START, unchangedSince: START } }),
      merge({ whenReady: true, step: { kind: 'waiting', for: { kind: 'conflicts', reason: 'This stack has conflicts that must be resolved' }, lookedAt: START, unchangedSince: START } }),
      merge({ number: 51, prs: LINE_PRS.slice(0, 2), whenReady: true, oneAtATime: true, step: { kind: 'waiting', for: { kind: 'retarget', number: 51 }, lookedAt: START, unchangedSince: START } }),
      merge({ number: 51, prs: LINE_PRS.slice(0, 2), whenReady: true, oneAtATime: true, step: { kind: 'waiting', for: { kind: 'checks', requiredPassed: 0, required: 1, optionalRunning: 0, number: 50 } } }),
      merge({ number: 51, prs: LINE_PRS.slice(0, 2), whenReady: true, oneAtATime: true, step: { kind: 'merging', sentAt: null, number: 50 } }),
      // Each PR's own, one armed from the page of a PR above it, whose head the viewer did not see.
      merge({ number: 51, prs: LINE_PRS.slice(1, 2), expectedHeadOid: undefined, whenReady: true, oneAtATime: true, step: { kind: 'waiting', for: { kind: 'retarget', number: 51 }, lookedAt: START, unchangedSince: START } }),
    ];
    expect(stackMergesSchema.parse(JSON.parse(JSON.stringify(kept)))).toEqual(kept);
    expect(stackMergesSchema.safeParse([{ ...merge(), step: { kind: 'paused' } }]).success).toBe(false);
  });
});

const START = Date.parse('2026-10-19T12:00:00Z');
const REPO = { owner: 'acme', name: 'widgets' };
/** #50, #51 and #52, a stack GitHub does not know (Graphite's comment), bottom first. */
const LINE_PRS = [
  { number: 50, title: 'Fix the receipt footer' },
  { number: 51, title: 'Show the zone on the receipt' },
  { number: 52, title: 'Print the receipt in the zone language' },
];

/** A stack merge of #41 and #42, from #42, just started, unless `changes` say otherwise. */
function merge(changes: Partial<StackMerge> = {}): StackMerge {
  return {
    id: 'm-1',
    repo: REPO,
    number: 42,
    prs: [
      { number: 41, title: 'Add the PARCS client' },
      { number: 42, title: 'Add zone switching to the PARCS adapter' },
    ],
    trunk: 'main',
    method: 'SQUASH',
    expectedHeadOid: 'h42',
    ignoreOptionalChecks: true,
    rebaseFirst: true,
    whenReady: false,
    startedAt: START,
    heads: null,
    step: { kind: 'starting' },
    trouble: null,
    ...changes,
  };
}

/**
 * #41 and #42 open at heads h41 and h42, every check passed (build and lint required on #41, build and test on #42) and
 * GitHub saying each can merge, unless `checks` or `verdicts` say otherwise; the merge box says nothing of the branches.
 */
function stack(checks: Partial<Record<41 | 42, CheckRunSummary[]>> = {}, verdicts: Partial<Record<41 | 42, StackReadiness['prs'][number]['verdict']>> = {}): StackReadiness {
  const pr = (number: 41 | 42, required: string[]) => {
    const own = checks[number] ?? required.map((name) => check(name, 'SUCCESS'));
    return {
      number,
      state: 'OPEN' as const,
      baseRefName: number === 41 ? 'main' : 'mona/parcs-client',
      headOid: `h${number}`,
      ci: { state: 'SUCCESS' as const, checks: own, counts: { success: own.length, failure: 0, pending: 0, other: 0 } },
      requiredCheckNames: required,
      verdict: verdicts[number] ?? { status: 'READY', mergeState: 'MERGEABLE' },
    };
  };
  return { mergeStatus: 'CLEAN', stackSection: null, prs: [pr(41, ['build', 'lint']), pr(42, ['build', 'test'])] };
}

/**
 * The open PRs `numbers` of a stack GitHub does not know, bottom first: the first on main and each other on the branch of
 * the one below it, at heads h50…, its required "build" passed and its own merge box saying it can merge, unless
 * `changes` say otherwise; the merge box read, the top PR's, says nothing in the way.
 */
function line(numbers: number[], changes: LineChanges = {}): StackReadiness {
  return {
    mergeStatus: 'CLEAN',
    stackSection: null,
    prs: numbers.map((number, index) => {
      const { checks = [check('build', 'SUCCESS')], ...change } = changes[number] ?? {};
      return {
        number,
        state: 'OPEN',
        baseRefName: index === 0 ? 'main' : `mona/receipt-${numbers[index - 1]}`,
        headOid: `h${number}`,
        ci: { state: 'SUCCESS', checks, counts: { success: checks.length, failure: 0, pending: 0, other: 0 } },
        requiredCheckNames: ['build'],
        verdict: { status: 'READY', mergeState: null },
        ...change,
      };
    }),
  };
}

function check(name: string, state: CheckRunSummary['state'], description: string | null = null): CheckRunSummary {
  return { name, state, url: null, description, group: null, startedAt: null, completedAt: null, runId: null };
}

/** The header stage of #42, open, unless `changes` say otherwise. */
function header(changes: Partial<PrStages['header']> = {}): PrStages['header'] {
  return {
    id: 'PR_42',
    repo: REPO,
    number: 42,
    title: 'Add zone switching to the PARCS adapter',
    url: 'https://github.com/acme/widgets/pull/42',
    author: { login: 'mona', avatarUrl: '', url: 'https://github.com/mona' },
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-19T00:00:00Z',
    mergedAt: null,
    headRefName: 'mona/zone-switching',
    baseRefName: 'mona/parcs-client',
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    commentCount: 0,
    nativeStack: { position: 2, size: 2 },
    bodyHtml: '',
    descriptionReactions: [],
    descriptionUrl: null,
    headOid: 'h42',
    headRepository: REPO,
    viewerCanUpdate: true,
    viewerDidAuthor: true,
    viewerLogin: 'mona',
    stackSource: 'native',
    ...changes,
  };
}

/**
 * GitHub through a tab, answering each method from `answers` (a method without an answer fails the test) and recording
 * what was asked, in order.
 */
function gitHub(answers: { [M in RpcMethod]?: (args: RpcMethods[M]['args']) => RpcMethods[M]['result'] }): GitHubThroughATab & { asked: Array<[RpcMethod, unknown]> } {
  const asked: Array<[RpcMethod, unknown]> = [];
  return {
    asked,
    async ask<M extends RpcMethod>(method: M, args: RpcMethods[M]['args']): Promise<RpcMethods[M]['result']> {
      asked.push([method, args]);
      const answer: ((args: RpcMethods[M]['args']) => RpcMethods[M]['result']) | undefined = answers[method];
      if (!answer) throw new Error(`Not expected: ${method}`);
      return answer(args);
    },
  };
}
