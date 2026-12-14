// Where the PR sits in its stack: GitHub's native stack (from the PR page's layout data) first, else the
// stack Graphite lists in its PR comment, else the line its branches make with the open PRs on and below them, else the PR
// alone.

import { z } from 'zod/mini';
import type { GraphiteStackPlace, PrDetail, PrSummary, RepoRef, Stack, StackBranches, StackEntry, UserRef } from '../model';
import { branchesIn } from './inbox';
import { githubUser, politely } from './session';

/**
 * The forks off each entry the first chunk of a stack the branches make shows: the PRs a search lists on an entry's head
 * branch are asked newest first, this many and the one the line goes on through, and the rest left for the whole stack.
 */
const FORKS_IN_FIRST_CHUNK = 5;

export async function resolveStack(
  subject: {
    current: PrSummary & Pick<PrDetail, 'headRepository'>;
    nativeStack: NativeStack | null;
    page: Document;
    /** The repository's default branch, where the page names it: the line its branches make stops there. */
    defaultBranch?: string;
    /**
     * A stack the branches make with every PR on each branch; without it, its first chunk (`lineOfBranches`), the rest
     * counted in `pending`. GitHub's stack and Graphite's comment come whole either way.
     */
    whole?: boolean;
  },
  lookups: {
    /** An entry's own page_data/stack_mergeability: GitHub's verdict on merging it with those below it; null when GitHub did not answer. */
    mergeability(number: number): Promise<StackMergeabilityAnswer | null>;
    /** The author's open PRs in this repository, for the Graphite comment's entries; empty when GitHub did not answer. */
    authorsOpenPulls(): Promise<PrSummary[]>;
    /**
     * The open PRs in this repository based on a branch (`base`) or from one (`head`), anyone's, as GitHub's search lists
     * them, for the line the viewed PR's branches make; empty when GitHub did not answer.
     */
    findOpenPullsByBranch(branch: { base: string } | { head: string }): Promise<PrSummary[]>;
    /** Another entry's conversations, from its own page_data/threads; null when GitHub did not answer. */
    conversations(number: number): Promise<PrSummary['conversations']>;
    /**
     * Another entry's own page_data/header, for who opened it and, for an entry the stack's listing names by its number
     * alone, its title and state; and another of the author's open PRs', for its branches, by which a lower PR's line is
     * continued above what Graphite's comment names; and a PR a branch search found, by whose branches it is confirmed.
     * Null when GitHub did not answer.
     */
    header(number: number): Promise<AuthorHeaderAnswer | null>;
  },
): Promise<Stack> {
  const { current, nativeStack } = subject;

  if (nativeStack && nativeStack.pulls.length > 0) {
    // GitHub lists the top of the stack first; position 1 is the PR closest to trunk.
    const bottomFirst = [...nativeStack.pulls].reverse();
    const viewedIndex = bottomFirst.findIndex((pull) => pull.number === current.number);
    // Merging the viewed PR as a stack merges every open PR from the bottom up to it, so GitHub's merge box asks each of
    // them its own verdict, three at a time here; the PRs above it are neither merged nor asked.
    const merging = bottomFirst.slice(0, viewedIndex + 1).filter((pull) => pull.state === 'OPEN');
    const verdicts = new Map(await politely(merging, 3, async (pull) => [pull.number, await lookups.mergeability(pull.number)] as const));
    const viewed: StackEntry = { ...current, parentNumber: bottomFirst[viewedIndex - 1]?.number ?? null, readyToMergeAsStack: verdicts.get(current.number)?.effectiveEntryStatus === 'READY' };
    const entries = bottomFirst.map((pull, index) =>
      pull.number === current.number
        ? viewed
        : stackNeighbour(current, {
            number: pull.number,
            title: pull.title,
            url: new URL(pull.url, 'https://github.com').href,
            state: pull.state === 'MERGED' || pull.state === 'CLOSED' ? pull.state : 'OPEN',
            isDraft: pull.state === 'DRAFT',
            headRefName: pull.headBranch,
            // The head of the PR below it; trunk for the bottom one.
            baseRefName: bottomFirst[index - 1]?.headBranch ?? nativeStack.baseBranch,
            parentNumber: bottomFirst[index - 1]?.number ?? null,
            mergeStatus: pull.state === 'DRAFT' ? 'DRAFT' : verdicts.get(pull.number)?.state === 'MERGEABLE' ? 'CLEAN' : 'UNKNOWN',
            nativeStack: { position: index + 1, size: nativeStack.size },
            readyToMergeAsStack: verdicts.get(pull.number)?.effectiveEntryStatus === 'READY',
          }),
    );
    return { entries: await withConversationsAndAuthors(entries, viewed, lookups), forks: [], currentIndex: entries.indexOf(viewed), trunk: nativeStack.baseBranch, source: 'native' };
  }

  const comment = graphiteStackComment(subject.page);
  if (comment && (comment.entries.length > 1 || comment.forks.length > 0) && comment.entries.some((entry) => entry.number === current.number)) {
    const open = new Map((await lookups.authorsOpenPulls()).map((pull) => [pull.number, pull]));
    const whole = await lineContinuedAbove(comment, open, current.repo, lookups.header);
    return { ...(await entriesAround(current, whole, open, lookups)), trunk: comment.trunk ?? current.baseRefName, source: 'graphite-comment' };
  }

  // Neither GitHub nor Graphite's comment names a stack (offstreetparking/core#10516-#10525, chained branch to branch,
  // had neither): the line the viewed PR's branches make with the open PRs on and below them, as the inbox chains its rows.
  const line = await lineOfBranches(current, subject.defaultBranch, lookups, subject.whole ?? false);
  if (line.entries.length > 1) return { ...(await entriesAround(current, line, line.pulls, lookups)), trunk: line.trunk, source: 'branches' };

  return { entries: [{ ...current, parentNumber: null }], forks: [], currentIndex: 0, trunk: current.baseRefName, source: 'none' };
}

/**
 * The stack Graphite's PR comment lists, or null when the conversation has no such comment. The comment lists one line of
 * the stack, the PR's own, from the top down: an item `* **#123**` for each PR, the viewed one marked 👈, and the trunk
 * last as `* \`main\``. GitHub renders each item's number as a reference link with the PR's title and a state icon. An
 * entry that other PRs branch off says so after its own link, `: 1 other dependent PR ([#9003](…))`, or, at the top of
 * the line with more than one, `: 2  dependent PRs ([#9002](…), [#9003](…))`, plain links to PRs whose own items the
 * comment does not have (read on offstreetparking/core#9029, #9604, #9003 and #8994, 2026-10-31). So `entries` is the
 * line bottom first, each with the entry below it as its parent (null on trunk), and `forks` the PRs off the line, each
 * with the entry whose item names it as its parent; the comment names nothing above a fork.
 */
export function graphiteStackComment(page: Document): { entries: GraphiteEntry[]; forks: GraphiteEntry[]; trunk: string | null } | null {
  const body = [...page.querySelectorAll('.timeline-comment-group[id^="issuecomment-"] .comment-body')].find((element) =>
    element.textContent?.includes('This stack of pull requests is managed by'),
  );
  if (!body) return null;
  const topFirst: Array<Omit<GraphiteEntry, 'parentNumber'>> = [];
  const forks: GraphiteEntry[] = [];
  let trunk: string | null = null;
  for (const item of body.querySelectorAll('li')) {
    const [link, ...dependents] = [...item.querySelectorAll('a[href*="/pull/"]')];
    const number = Number(/\/pull\/(\d+)/.exec(link?.getAttribute('href') ?? '')?.[1] ?? /#(\d+)/.exec(item.textContent ?? '')?.[1]);
    if (number) {
      topFirst.push(pullNamedBy(link, number, item.querySelector('svg.octicon')));
      // The PRs its item names as branching off it, each with a state icon only where GitHub rendered its link as a
      // reference.
      for (const dependent of dependents) {
        const fork = Number(/\/pull\/(\d+)/.exec(dependent.getAttribute('href') ?? '')?.[1]);
        if (fork) forks.push({ ...pullNamedBy(dependent, fork, dependent.closest('.reference')?.querySelector('svg.octicon') ?? null), parentNumber: number });
      }
    } else if (item.querySelector(':scope > code')) {
      trunk = item.querySelector(':scope > code')?.textContent?.trim() ?? null;
    }
  }
  const entries = topFirst.reverse().map((entry, index, bottomFirst) => ({ ...entry, parentNumber: bottomFirst[index - 1]?.number ?? null }));
  return entries.length > 0 ? { entries, forks, trunk } : null;
}

/**
 * Where the PR numbered `number` sits in the stack Graphite's comment lists, as Graphite's inbox chip counts it: its place
 * on its own line, merged and closed entries too, of how many entries the line has, the forks off it left out (core#9029,
 * with #9003 branching off its #8994, reads 6/6). The comment on a PR's page lists that PR's own line; a PR it names as a
 * fork counts its own line all the same: the entries below it down to trunk, itself, and the forks that continue it, as
 * its own page's comment would list them. Null when the comment does not name the PR, or its line is the PR alone.
 */
export function graphiteStackPlace(comment: { entries: GraphiteEntry[]; forks: GraphiteEntry[] }, number: number): GraphiteStackPlace | null {
  const index = comment.entries.findIndex((entry) => entry.number === number);
  if (index >= 0) return comment.entries.length > 1 ? { position: index + 1, size: comment.entries.length } : null;
  const fork = comment.forks.find((entry) => entry.number === number);
  if (!fork) return null;
  const named = [...comment.entries, ...comment.forks];
  let below = 0;
  for (let parent = fork.parentNumber; parent !== null; parent = named.find((entry) => entry.number === parent)?.parentNumber ?? null) below++;
  let above = 0;
  for (let child = comment.forks.find((entry) => entry.parentNumber === number); child; child = comment.forks.find((entry) => entry.parentNumber === child.number)) above++;
  return { position: below + 1, size: below + 1 + above };
}

/**
 * Who opened a PR, as its page header (`page_data/header`) names them, for its entry in another PR's stack:
 * `pullRequest.author`, a bot or app the way GitHub gives it, and the ghost account when GitHub names nobody, like the PR's
 * own page does. Null when the header says nothing about the pull request.
 */
export function authorIn(header: AuthorHeaderAnswer): UserRef | null {
  const pull = header.pullRequest;
  return pull ? githubUser(pull.author?.login ?? 'ghost', pull.author?.avatarUrl) : null;
}

/**
 * Graphite's comment with its line continued above what it names. On a lower PR the comment lists the line up to the one
 * PR directly above it and names that PR's dependents by number alone, nothing above them (core#10166 lists #10166, #10167
 * and #10167's #10181 and #10168 of a nine-PR stack). So, when it names PRs off the line's top, each of the author's other
 * open PRs, those dependents among them, is asked for its page header's branches, three at a time, and the line continues
 * from its top through the child with the tallest chain of them above it, a PR sitting on another whose head branch is its
 * base branch in this repository, the newest on a tie, up to where no child is left; every other child along the
 * way is a fork off its parent, as the comment's own are. A named dependent the author's open PRs do not include (a
 * closed one, another author's) stays the fork the comment names, as does any PR whose header GitHub does not answer, so
 * with none answered the stack is the comment's alone. PRs above by another author beyond what the comment names are not
 * found: the search lists the author's alone. A top PR's comment names nothing off its top and asks for nothing.
 */
async function lineContinuedAbove(
  comment: { entries: GraphiteEntry[]; forks: GraphiteEntry[] },
  open: Map<number, PrSummary>,
  repo: RepoRef,
  header: (number: number) => Promise<AuthorHeaderAnswer | null>,
): Promise<{ entries: GraphiteEntry[]; forks: GraphiteEntry[] }> {
  const top = comment.entries.at(-1);
  if (!top || !comment.forks.some((fork) => fork.parentNumber === top.number)) return comment;
  // The line's own entries and the forks the comment names off its lower entries already have their places.
  const placed = [...comment.entries, ...comment.forks.filter((fork) => fork.parentNumber !== top.number)];
  const candidates = await withBranches(
    [...open.values()].filter((pull) => !placed.some((entry) => entry.number === pull.number)),
    repo,
    header,
  );
  // The comment says which PRs sit on the top; the branches say which sit on each of those.
  const childrenOf = (number: number): Candidate[] => {
    const head = candidates.find((candidate) => candidate.pull.number === number)?.branches.headRefName;
    return number === top.number
      ? candidates.filter((candidate) => comment.forks.some((fork) => fork.number === candidate.pull.number && fork.parentNumber === top.number))
      : candidates.filter((candidate) => head && candidate.branches.baseRefName === head);
  };
  const chain = await tallestChainAbove(top.number, async (number) => childrenOf(number), []);
  const onLine = [top.number, ...chain.map((candidate) => candidate.pull.number)];
  return {
    entries: [...comment.entries, ...chain.map((candidate, index) => ({ ...candidate.pull, parentNumber: onLine[index] ?? null }))],
    forks: [
      ...comment.forks.filter((fork) => !onLine.includes(fork.number)),
      ...chain.flatMap((candidate) =>
        childrenOf(candidate.pull.number)
          .filter((child) => !onLine.includes(child.pull.number))
          .map((child) => ({ ...child.pull, parentNumber: candidate.pull.number })),
      ),
    ],
  };
}

/**
 * The tallest chain of PRs stacked above the PR numbered `number`, bottom first: the child with the most PRs above it,
 * then its own tallest chain. On a tie the newest child (the highest number) goes on, as Graphite draws core#11578,
 * whose children have nothing above them: its line goes on through #11590, the newest. `below` is the chain up to it,
 * which a child never repeats, so branches that name each other end the chain. Children are asked for one PR at a time,
 * newest first, as the line's search finds them.
 */
async function tallestChainAbove(number: number, childrenOf: (number: number) => Promise<Candidate[]>, below: number[]): Promise<Candidate[]> {
  let tallest: Candidate[] = [];
  for (const child of (await childrenOf(number)).toSorted((a, b) => b.pull.number - a.pull.number)) {
    if (child.pull.number === number || below.includes(child.pull.number)) continue;
    const chain = [child, ...(await tallestChainAbove(child.pull.number, childrenOf, [...below, number]))];
    if (chain.length > tallest.length) tallest = chain;
  }
  return tallest;
}

/**
 * A stack entry known only from what the stack lists about it, in the viewed PR's repository. The listing names nobody,
 * so who opened it is unknown until its own page header says.
 */
function stackNeighbour(
  current: PrSummary,
  known: Pick<StackEntry, 'number' | 'title' | 'url' | 'state' | 'isDraft' | 'headRefName' | 'baseRefName' | 'parentNumber' | 'mergeStatus' | 'nativeStack' | 'readyToMergeAsStack'>,
): StackEntry {
  return {
    ...known,
    id: `${current.repo.owner}/${current.repo.name}#${known.number}`,
    repo: current.repo,
    author: null,
    createdAt: '',
    updatedAt: '',
    mergedAt: null,
    reviewDecision: 'NONE',
    reviewers: [],
    ci: { state: 'NONE', checks: [], counts: { success: 0, failure: 0, pending: 0, other: 0 } },
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    labels: [],
    commentCount: 0,
    unread: null,
    isInMergeQueue: false,
    autoMerge: null,
    conversations: null,
  };
}

/**
 * The entries, each but the viewed PR with its conversations and, where the stack's listing did not say, who opened it,
 * three entries at a time; the page counts the viewed PR's conversations from the threads it shows. An entry the listing
 * names by its number alone (Graphite's comment links a fork plainly, `#9003`) takes its title and state from the same
 * header, which gives the state as the PR's own page does (OPEN, DRAFT, MERGED or CLOSED); one it named with a title and
 * an icon keeps them.
 */
function withConversationsAndAuthors(
  entries: StackEntry[],
  current: Pick<PrSummary, 'number'>,
  lookups: { conversations(number: number): Promise<PrSummary['conversations']>; header(number: number): Promise<AuthorHeaderAnswer | null> },
): Promise<StackEntry[]> {
  return politely(entries, 3, async (entry): Promise<StackEntry> => {
    if (entry.number === current.number) return entry;
    const [conversations, header] = await Promise.all([lookups.conversations(entry.number), entry.author ? null : lookups.header(entry.number)]);
    const unnamed = entry.title === `#${entry.number}`;
    const state = header?.pullRequest?.state;
    return {
      ...entry,
      conversations,
      author: entry.author ?? (header && authorIn(header)),
      ...(unnamed && header?.pullRequest?.title && { title: header.pullRequest.title }),
      ...(unnamed && (state === 'MERGED' || state === 'CLOSED') && { state, isDraft: false }),
      ...(unnamed && (state === 'OPEN' || state === 'DRAFT') && { state: 'OPEN', isDraft: state === 'DRAFT' }),
    };
  });
}

/**
 * page_data/stack_mergeability (the fields read here): GitHub's verdict on one PR of a native stack, asked of that PR's
 * own page data, `{ state, effectiveEntryStatus, isInAutoMergeRange, channels, statusCheckChannels }` (verified signed in,
 * 2026-10-15). `effectiveEntryStatus` is READY when GitHub can merge the PR with the open ones below it; GitHub's bundle
 * names the others (NOT_READY, BLOCKED_DOWNSTACK, DRAFT, CLOSED, MERGE_CONFLICTS, NEEDS_REBASE, MERGED, …), each read
 * here as not ready, as is an answer without one, which GitHub's own page reads as NOT_READY. `state` is the PR's merge
 * requirements' state, as its merge box names it (MERGEABLE, MERGEABLE_IF_STATUSES_PASS, UNMERGEABLE, UNKNOWN).
 */
export const stackMergeabilityAnswer = z.object({ state: z.nullish(z.string()), effectiveEntryStatus: z.nullish(z.string()) });

type StackMergeabilityAnswer = z.infer<typeof stackMergeabilityAnswer>;

/**
 * page_data/header, for who opened the PR, its title and state, and its branches (the fields read here). Its
 * `pullRequest` carries the fields of the page's own `pullRequestsLayoutRoute.pullRequest`
 * (docs/research/github-web-endpoints.md), whose `state` is OPEN, DRAFT, MERGED or CLOSED; `title` is read by that same
 * name and stays unread where GitHub leaves it out.
 */
export const authorHeaderAnswer = z.object({
  pullRequest: z.nullish(
    z.object({
      author: z.nullish(z.object({ login: z.nullish(z.string()), avatarUrl: z.nullish(z.string()) })),
      title: z.nullish(z.string()),
      state: z.nullish(z.string()),
      // The branches, as `branchesIn` reads them, by which a lower PR's line is continued above Graphite's comment.
      baseBranch: z.nullish(z.string()),
      headBranch: z.nullish(z.string()),
      headRepositoryOwnerLogin: z.nullish(z.string()),
      headRepositoryName: z.nullish(z.string()),
    }),
  ),
});

type AuthorHeaderAnswer = z.infer<typeof authorHeaderAnswer>;

/** `pullRequestsLayoutRoute.stack` (observed): pulls listed top of the stack first. */
export const nativeStackSchema = z.object({
  baseBranch: z.string(),
  position: z.number(),
  size: z.number(),
  pulls: z.array(z.object({ number: z.number(), title: z.string(), state: z.string(), url: z.string(), headBranch: z.string(), headOid: z.nullish(z.string()) })),
});

export type NativeStack = z.infer<typeof nativeStackSchema>;

/**
 * One of the author's open PRs the comment does not place, or, without a comment, a PR the search found on or from a
 * branch of the line, with the branches its page header names; the viewed PR, on that line, with its own.
 */
interface Candidate {
  pull: PrSummary;
  branches: StackBranches;
}

interface GraphiteEntry {
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
  /** The entry it is stacked on, as the comment's order or the item naming it says; null on trunk. */
  parentNumber: number | null;
}

/**
 * What Graphite's comment says of the PR a link of it names: the title its reference gives (without the `#n` GitHub adds),
 * else its number, its address, and its state by the icon GitHub rendered for it, open where there is none.
 */
function pullNamedBy(link: Element | undefined, number: number, icon: Element | null): Omit<GraphiteEntry, 'parentNumber'> {
  const title = link?.cloneNode(true);
  if (title instanceof Element) title.querySelector('.issue-shorthand')?.remove();
  const state = icon?.getAttribute('class') ?? '';
  return {
    number,
    title: title?.textContent?.trim() || `#${number}`,
    url: link ? new URL(link.getAttribute('href') ?? '', 'https://github.com').href : '',
    state: state.includes('octicon-git-merge') ? 'MERGED' : state.includes('octicon-git-pull-request-closed') ? 'CLOSED' : 'OPEN',
    isDraft: state.includes('octicon-git-pull-request-draft'),
  };
}

/**
 * The stack as the card shows it around the viewed PR: at most 25 entries of its line, centred on it, and the forks off
 * them, each as the search (`open`) lists it, else as the stack's listing names it, with its conversations and, where
 * neither said, who opened it; and the PRs still to come off those entries.
 */
async function entriesAround(
  current: PrSummary,
  whole: { entries: GraphiteEntry[]; forks: GraphiteEntry[]; pending?: Stack['pending'] },
  open: Map<number, PrSummary>,
  lookups: { conversations(number: number): Promise<PrSummary['conversations']>; header(number: number): Promise<AuthorHeaderAnswer | null> },
): Promise<Pick<Stack, 'entries' | 'forks' | 'currentIndex' | 'pending'>> {
  const index = whole.entries.findIndex((entry) => entry.number === current.number);
  const start = Math.max(0, Math.min(index - 12, whole.entries.length - 25));
  const line = whole.entries.slice(start, start + 25);
  const forks = whole.forks.filter((fork) => line.some((entry) => entry.number === fork.parentNumber));
  const pending = whole.pending?.filter(({ parentNumber }) => line.some((entry) => entry.number === parentNumber)) ?? [];
  const named = [...line, ...forks].map((entry): StackEntry => {
    const known = entry.number === current.number ? current : open.get(entry.number);
    return known
      ? { ...known, parentNumber: entry.parentNumber }
      : stackNeighbour(current, { ...entry, headRefName: '', baseRefName: '', mergeStatus: entry.isDraft ? 'DRAFT' : 'UNKNOWN', nativeStack: null });
  });
  const found = await withConversationsAndAuthors(named, current, lookups);
  return {
    entries: found.slice(0, line.length),
    forks: found.slice(line.length),
    currentIndex: line.findIndex((entry) => entry.number === current.number),
    ...(pending.length > 0 && { pending }),
  };
}

/**
 * The line the viewed PR's branches make with the open PRs on and below them, anyone's, where neither GitHub nor
 * Graphite's comment names a stack, as the inbox's "Group by stack" chains its rows: a PR whose base branch is another's
 * head branch in this repository sits on it. Down, parent by parent: the open PR from the entry's base branch, found by
 * a `head:` search, until the base is the repository's default branch (asked anyway where the page did not name it) or no
 * open PR is from it; that base is the trunk. Up, the child with the tallest chain above it, as `tallestChainAbove` picks
 * it, the children of each PR it explores found by a `base:` search; every other child of the viewed PR or one above it
 * is a fork off it (the children of the PRs below it are not looked for). A PR from a fork, the viewed one too, has no
 * head branch here, so nothing is searched on it. That `/pulls/search` honours `base:` and `head:` signed in is
 * UNVERIFIED (GitHub's REST search did on offstreetparking/core, 2026-12-08, and on core#11578, 2026-12-13, it listed PRs
 * on its head branch), so each PR a search finds is confirmed by its own page header's branches, three at a time, and
 * dropped unless they say it is from or on that branch. Every PR it lists is asked, as many as the card's 25 entries can
 * still take, so which it lists first (UNVERIFIED without a `sort:`) changes nothing; the first five alone left
 * core#11578, with more than five on its head branch, short. Three dropped in a row, as their headers answer, and the
 * search is taken to have ignored its qualifier: the rest it lists are not asked, and it finds nothing more. At most 25
 * searches in all, the card's 25-entry window. `pulls` is every PR found, as the search lists it. Without `whole`, the
 * first chunk alone (core#11578, with eleven PRs on its head branch, cost 37 requests before the card drew anything):
 * of the PRs a `base:` search lists, only the newest `FORKS_IN_FIRST_CHUNK` and one more are asked, in the order it lists
 * them, so a PR's line goes on through the tallest chain among them and the others are its forks; the rest are counted,
 * by the PR they sit on, in `pending` (the viewed PR's and those above it alone, whose forks are drawn), for the whole
 * stack to ask. A search given up on leaves none.
 */
async function lineOfBranches(
  current: PrSummary & Pick<PrDetail, 'headRepository'>,
  defaultBranch: string | undefined,
  lookups: {
    findOpenPullsByBranch(branch: { base: string } | { head: string }): Promise<PrSummary[]>;
    header(number: number): Promise<AuthorHeaderAnswer | null>;
  },
  whole: boolean,
): Promise<{ entries: GraphiteEntry[]; forks: GraphiteEntry[]; pending: NonNullable<Stack['pending']>; trunk: string; pulls: Map<number, PrSummary> }> {
  const inRepository =
    current.headRepository?.owner.toLowerCase() === current.repo.owner.toLowerCase() && current.headRepository?.name.toLowerCase() === current.repo.name.toLowerCase();
  const viewed: Candidate = { pull: current, branches: { baseRefName: current.baseRefName, headRefName: inRepository ? current.headRefName : null } };
  // Every PR found so far, by number, so none is found twice: a chain that comes back on itself stops.
  const found = new Map([[current.number, viewed]]);
  let searches = 0;
  // The PRs a search found on or from `branch` that its header confirms, of the newest `asking` it lists, and how many
  // it listed that were not asked.
  const confirmedBy = async (
    branch: { base: string } | { head: string },
    confirms: (branches: StackBranches) => boolean,
    asking = Infinity,
  ): Promise<{ confirmed: Candidate[]; notAsked: number }> => {
    searches++;
    const search = 'base' in branch ? `base:${branch.base}` : `head:${branch.head}`;
    let droppedInARow = 0;
    let givenUp = false;
    const listed = (await lookups.findOpenPullsByBranch(branch)).filter((pull) => !found.has(pull.number)).slice(0, 25 - found.size);
    const newest = new Set(listed.map((pull) => pull.number).toSorted((a, b) => b - a).slice(0, asking));
    const asked = await politely(listed.filter((pull) => newest.has(pull.number)), 3, async (pull): Promise<Candidate[]> => {
      if (givenUp) return [];
      const answer = await lookups.header(pull.number);
      const branches = answer && branchesIn(answer, current.repo);
      if (branches && confirms(branches)) {
        droppedInARow = 0;
        return [{ pull, branches }];
      }
      // Whether a PR is left out turns on what GitHub answered, so the console says which and why.
      console.debug(
        '[gg]',
        `#${pull.number}, which the search for ${search} found, is left out of the stack:`,
        branches ? `its page header says it is from ${branches.headRefName ?? 'another repository'} onto ${branches.baseRefName}` : 'GitHub did not answer its page header, or it names no base branch',
      );
      droppedInARow++;
      if (droppedInARow === 3) {
        givenUp = true;
        console.debug('[gg]', `three PRs in a row that the search for ${search} found are left out, as if it ignored its qualifier; the rest it found are not asked`);
      }
      return [];
    });
    const confirmed = asked.flat();
    for (const candidate of confirmed) found.set(candidate.pull.number, candidate);
    // The whole stack gives up on such a search too, so none of it is left for the whole.
    return { confirmed, notAsked: givenUp ? 0 : listed.length - newest.size };
  };

  // Down, parent by parent, to the default branch or a branch no open PR is from.
  const below: Candidate[] = [];
  let base = current.baseRefName;
  while (base !== defaultBranch && searches < 25) {
    const branch = base;
    const [parent] = (await confirmedBy({ head: branch }, (branches) => branches.headRefName === branch)).confirmed;
    if (!parent) break;
    below.unshift(parent);
    base = parent.branches.baseRefName;
  }

  // Each PR's children, searched for once: none on a fork's head branch, and none looked for past 25 searches. Those the
  // first chunk leaves for the whole stack are counted by the PR they sit on.
  const children = new Map<number, Promise<Candidate[]>>();
  const pending: NonNullable<Stack['pending']> = [];
  const childrenOn = async (number: number, head: string | null): Promise<Candidate[]> => {
    if (!head || searches >= 25) return [];
    const { confirmed, notAsked } = await confirmedBy({ base: head }, (branches) => branches.baseRefName === head, whole ? Infinity : FORKS_IN_FIRST_CHUNK + 1);
    if (notAsked > 0) pending.push({ parentNumber: number, count: notAsked });
    return confirmed;
  };
  const childrenOf = (number: number): Promise<Candidate[]> => {
    const asked = children.get(number) ?? childrenOn(number, found.get(number)?.branches.headRefName ?? null);
    children.set(number, asked);
    return asked;
  };
  const above = await tallestChainAbove(current.number, childrenOf, below.map((candidate) => candidate.pull.number));
  const line = [...below, viewed, ...above];
  const onLine = line.map((candidate) => candidate.pull.number);
  const forks = await Promise.all(
    [viewed, ...above].map(async (candidate) =>
      (await childrenOf(candidate.pull.number)).filter((child) => !onLine.includes(child.pull.number)).map((child) => ({ ...child.pull, parentNumber: candidate.pull.number })),
    ),
  );
  return {
    entries: line.map((candidate, index) => ({ ...candidate.pull, parentNumber: onLine[index - 1] ?? null })),
    forks: forks.flat(),
    pending: pending.filter(({ parentNumber }) => [viewed, ...above].some((candidate) => candidate.pull.number === parentNumber)),
    trunk: line[0]?.branches.baseRefName ?? current.baseRefName,
    pulls: new Map([...found.values()].map((candidate) => [candidate.pull.number, candidate.pull])),
  };
}

/**
 * Each of `pulls` with the branches its page header names, as `branchesIn` reads them, three at a time; one whose header
 * GitHub does not answer, or names no base branch, is left out.
 */
async function withBranches(pulls: PrSummary[], repo: RepoRef, header: (number: number) => Promise<AuthorHeaderAnswer | null>): Promise<Candidate[]> {
  const asked = await politely(pulls, 3, async (pull) => {
    const answer = await header(pull.number);
    return { pull, branches: answer && branchesIn(answer, repo) };
  });
  return asked.flatMap(({ pull, branches }) => (branches ? [{ pull, branches }] : []));
}
