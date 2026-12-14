// What merging a GitHub-native stack in the background waits on (src/lib/stack-merges.ts), read with the PR page's own
// readers (pr-stages.ts): each merged PR's header (its state, base branch and head commit) and checks stages, GitHub's
// dynamic workflow runs included, its own page_data/stack_mergeability, and the merge box stage of the PR the stack
// merges from. A PR in no native stack, which "Merge when ready" merges alone or one at a time, is read the same way but
// for GitHub's verdict (mergeVerdict).

import type { RepoRef, StackReadiness } from '../model';
import type { MergeMethod } from '../rpc';
import { getSettings } from '../settings';
import { fetchPrStage } from './pr-stages';
import { getJson, politely } from './session';
import { stackMergeabilityAnswer } from './stack';

/** For `prs`, the PRs merging the stack from `number` merges, bottom first. */
export async function stackReadiness({ repo, number, prs }: { repo: RepoRef; number: number; prs: number[] }): Promise<StackReadiness> {
  // The merge method the PR page asks GitHub's verdicts for.
  const { mergeMethod } = await getSettings();
  const [mergeBox, each] = await Promise.all([
    fetchPrStage('mergeBox', { repo, number }),
    // Three PRs at a time; the stages of one PR share its page while they are on their way.
    politely(prs, 3, async (pr) => {
      const [header, checks, verdict] = await Promise.all([
        fetchPrStage('header', { repo, number: pr }),
        fetchPrStage('checks', { repo, number: pr }),
        mergeVerdict({ repo, number: pr }, mergeMethod),
      ]);
      return {
        number: pr,
        state: header.state,
        baseRefName: header.baseRefName,
        headOid: header.headOid,
        ci: checks.ci,
        requiredCheckNames: checks.requiredCheckNames,
        verdict,
      };
    }),
  ]);
  return { mergeStatus: mergeBox.mergeStatus, stackSection: mergeBox.stackSection, prs: each };
}

/**
 * GitHub's verdict on merging one PR now. In a native stack, its own page_data/stack_mergeability: with the open PRs
 * below it. In none, where that route is not known to answer, its merge box's: READY where GitHub merges it (CLEAN,
 * HAS_HOOKS, or UNSTABLE, an optional check failing, which GitHub merges over), else the box's status (BLOCKED, BEHIND,
 * DIRTY, UNKNOWN). A draft is DRAFT either way, GitHub's word for one in a stack, until it is marked ready for review.
 */
async function mergeVerdict(pull: { repo: RepoRef; number: number }, mergeMethod: MergeMethod): Promise<StackReadiness['prs'][number]['verdict']> {
  // The header stage asked for the same PR at once shares its page.
  const { isDraft, nativeStack } = await fetchPrStage('header', pull);
  if (isDraft) return { status: 'DRAFT', mergeState: null };
  if (!nativeStack) {
    const { mergeStatus } = await fetchPrStage('mergeBox', pull);
    return { status: mergeStatus === 'CLEAN' || mergeStatus === 'HAS_HOOKS' || mergeStatus === 'UNSTABLE' ? 'READY' : mergeStatus, mergeState: null };
  }
  const verdict = await getJson(`/${pull.repo.owner}/${pull.repo.name}/pull/${pull.number}/page_data/stack_mergeability?merge_method=${mergeMethod}&bypass_requirements=false`, stackMergeabilityAnswer);
  return { status: verdict.effectiveEntryStatus ?? null, mergeState: verdict.state ?? null };
}
