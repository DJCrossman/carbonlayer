// Normalised domain model shared by the content script (producer, src/lib/github-web/) and the UIs (consumers).
// Nothing here is GitHub-shaped; github-web maps GitHub's page data and page_data routes into these. Each type is its
// zod schema's, which reads what the app gets back from the content script (src/lib/rpc.ts) and from the page's cache.

import { z } from 'zod/mini';
import { graphiteFilterSchema } from './graphite';

export const repoRefSchema = z.object({ owner: z.string(), name: z.string() });

export type RepoRef = z.infer<typeof repoRefSchema>;

/** A repository the viewer can pick, the way GitHub's repository picker lists it. */
export const repoCandidateSchema = z.extend(repoRefSchema, { isPrivate: z.boolean() });

export type RepoCandidate = z.infer<typeof repoCandidateSchema>;

/** A repository GitHub's homepage lists under "Top repositories", with its owner's avatar when GitHub showed one. */
export const topRepositorySchema = z.object({ owner: z.string(), name: z.string(), url: z.string(), avatarUrl: z.nullable(z.string()) });

export type TopRepository = z.infer<typeof topRepositorySchema>;

/** An account whose pull requests an inbox shows: an organization the viewer belongs to, or the viewer's own account. */
export const organizationSchema = z.object({
  login: z.string(),
  avatarUrl: z.string(),
  /** The viewer's own account, searched as `user:` rather than `org:`. */
  isViewer: z.boolean(),
});

export type Organization = z.infer<typeof organizationSchema>;

/** Someone in an organization, the way its People page lists them. */
export const orgMemberSchema = z.object({
  login: z.string(),
  /** Their name, when they gave GitHub one. */
  name: z.nullable(z.string()),
  avatarUrl: z.string(),
});

export type OrgMember = z.infer<typeof orgMemberSchema>;

export const userRefSchema = z.object({ login: z.string(), avatarUrl: z.string(), url: z.string() });

export type UserRef = z.infer<typeof userRefSchema>;

/** GitHub's reviewDecision, with NONE when no review is required and none given. */
export const reviewDecisionSchema = z.enum(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', 'NONE']);

export type ReviewDecision = z.infer<typeof reviewDecisionSchema>;

export const checkStateSchema = z.enum(['SUCCESS', 'FAILURE', 'PENDING', 'SKIPPED', 'NEUTRAL', 'CANCELLED', 'NONE']);

export type CheckState = z.infer<typeof checkStateSchema>;

export const checkRunSummarySchema = z.object({
  name: z.string(),
  state: checkStateSchema,
  url: z.nullable(z.string()),
  description: z.nullable(z.string()),
  /** Workflow / app name when known (e.g. "GitHub Actions"), used for grouping. */
  group: z.nullable(z.string()),
  startedAt: z.nullable(z.string()),
  completedAt: z.nullable(z.string()),
  /** The GitHub Actions workflow run this check is a job of; null for other apps' checks. Re-runs go by run. */
  runId: z.nullable(z.string()),
});

export type CheckRunSummary = z.infer<typeof checkRunSummarySchema>;

export const ciSummarySchema = z.object({
  state: checkStateSchema,
  checks: z.array(checkRunSummarySchema),
  counts: z.object({ success: z.number(), failure: z.number(), pending: z.number(), other: z.number() }),
});

export type CiSummary = z.infer<typeof ciSummarySchema>;

/** GitHub's mergeStateStatus plus DRAFT so the UI has one field to switch on. */
export const mergeStatusSchema = z.enum(['CLEAN', 'HAS_HOOKS', 'UNSTABLE', 'BLOCKED', 'BEHIND', 'DIRTY', 'DRAFT', 'UNKNOWN']);

export type MergeStatus = z.infer<typeof mergeStatusSchema>;

/** How a pull request merges: a merge commit, squashed or rebased. */
export const mergeMethodSchema = z.enum(['MERGE', 'SQUASH', 'REBASE']);

export const reviewerSummarySchema = z.object({
  /** A user, bot, or a team (`login` holds the team's `org/slug`). */
  kind: z.enum(['user', 'team']),
  user: userRefSchema,
  /** Latest opinionated review state from this reviewer, or PENDING when only requested. */
  state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'PENDING', 'DISMISSED']),
  /** GitHub's numeric user or team id, which requesting and removing reviewers name; absent where GitHub does not give it (the inbox). */
  id: z.optional(z.string()),
  /** Whether the viewer may ask this reviewer to review again (a completed review GitHub offers to re-request). */
  canReRequest: z.optional(z.boolean()),
});

export type ReviewerSummary = z.infer<typeof reviewerSummarySchema>;

/** Someone the viewer can ask for a review, the way GitHub's reviewer picker lists them. */
export const reviewerCandidateSchema = z.object({
  /** GitHub's numeric user or team id. */
  id: z.string(),
  /** A user's login, or a team's `org/slug`. */
  login: z.string(),
  name: z.nullable(z.string()),
  avatarUrl: z.string(),
  kind: z.enum(['user', 'team']),
});

export type ReviewerCandidate = z.infer<typeof reviewerCandidateSchema>;

export const labelSummarySchema = z.object({ name: z.string(), color: z.string() });

export type LabelSummary = z.infer<typeof labelSummarySchema>;

/** A label of the PR's repository, the way GitHub's labels menu on the PR lists it. */
export const labelCandidateSchema = z.extend(labelSummarySchema, {
  /** GitHub's numeric label id, which setting the PR's labels names. */
  id: z.string(),
  /** What the label is for, when GitHub's menu says. */
  description: z.nullable(z.string()),
});

export type LabelCandidate = z.infer<typeof labelCandidateSchema>;

/** Someone GitHub's assignees menu on the PR offers, with the name they gave GitHub, when they gave one. */
export const assigneeCandidateSchema = z.extend(userRefSchema, { name: z.nullable(z.string()) });

export type AssigneeCandidate = z.infer<typeof assigneeCandidateSchema>;

/** One row in the inbox and one entry in a stack. */
export const prSummarySchema = z.object({
  id: z.string(),
  repo: repoRefSchema,
  number: z.number(),
  title: z.string(),
  url: z.string(),
  author: userRefSchema,
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  isDraft: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  mergedAt: z.nullable(z.string()),
  headRefName: z.string(),
  baseRefName: z.string(),
  reviewDecision: reviewDecisionSchema,
  reviewers: z.array(reviewerSummarySchema),
  ci: ciSummarySchema,
  mergeStatus: mergeStatusSchema,
  additions: z.number(),
  deletions: z.number(),
  changedFiles: z.number(),
  labels: z.array(labelSummarySchema),
  /** Comment + review-comment count, for the inbox row. */
  commentCount: z.number(),
  /** GitHub's isReadByViewer, inverted; null when GitHub does not report it. */
  unread: z.nullable(z.boolean()),
  isInMergeQueue: z.boolean(),
  autoMerge: z.nullable(z.object({ method: mergeMethodSchema })),
  /** GitHub-native stacked PR position (1 = closest to trunk); null for Graphite stacks and plain PRs. */
  nativeStack: z.nullable(z.object({ position: z.number(), size: z.number() })),
  /** Its review conversations (threads), how many resolved of how many, the way Graphite counts them; null while unknown. */
  conversations: z.nullable(z.object({ resolved: z.number(), total: z.number() })),
});

export type PrSummary = z.infer<typeof prSummarySchema>;

/**
 * What the inbox learns about a row after GitHub's dashboard listed it, from the PR's own page data: its mergeability,
 * reviewers and the review verdict they make, line counts and conversations, the viewer's own review, for failing checks
 * which checks fail and which are required, and for an open PR its branches, by which the inbox finds its stack. The PR
 * page's stack card shows the same for each other entry. A field is absent where GitHub did not say.
 */
export const prEnrichmentSchema = z.extend(
  z.partial(
    z.pick(prSummarySchema, { mergeStatus: true, reviewers: true, reviewDecision: true, additions: true, deletions: true, ci: true, headRefName: true, baseRefName: true, conversations: true }),
  ),
  {
    /** The signed-in viewer's own state among the reviewers; null when they are not one. */
    viewerReview: z.optional(z.nullable(reviewerSummarySchema.shape.state)),
    /** The names of the required checks, once GitHub has listed the checks and said which are required. */
    requiredCheckNames: z.optional(z.array(z.string())),
    /** Why the merge box says the PR cannot merge, in its words. */
    mergeBlockedReason: z.optional(z.string()),
  },
);

export type PrEnrichment = z.infer<typeof prEnrichmentSchema>;

/**
 * A PR's branches the way its page header names them, by which "Group by stack" chains the inbox's rows before they are
 * enriched. `headRefName` is null for a PR from a fork: its head branch says nothing about this repository's stacks.
 */
export const stackBranchesSchema = z.object({ baseRefName: z.string(), headRefName: z.nullable(z.string()) });

export type StackBranches = z.infer<typeof stackBranchesSchema>;

/**
 * Where a PR sits in the stack Graphite's comment on its page lists, the way Graphite's inbox counts it: `position` from
 * the bottom (1 is closest to trunk) on the PR's own line, merged and closed entries too, of `size` entries, the forks off
 * the line left out.
 */
export const graphiteStackPlaceSchema = z.object({ position: z.number(), size: z.number() });

export type GraphiteStackPlace = z.infer<typeof graphiteStackPlaceSchema>;

/**
 * One PR in a stack. Its author is null where GitHub did not say who opened it: an entry the stack's own listing names
 * (which names nobody) whose page header GitHub did not answer.
 */
export const stackEntrySchema = z.extend(prSummarySchema, {
  author: z.nullable(userRefSchema),
  /**
   * The number of the PR it is stacked on: the entry below it on its own line, or for a fork the entry it branches from;
   * null for one on trunk.
   */
  parentNumber: z.nullable(z.number()),
  /**
   * Whether GitHub can merge it now with the open PRs below it, as one stack: its own `stack_mergeability` says READY.
   * GitHub is asked for each open PR of a GitHub-native stack from the bottom up to the viewed one; false for the others
   * of such a stack, absent outside one.
   */
  readyToMergeAsStack: z.optional(z.boolean()),
  /**
   * Whether GitHub merges it once it and the other PRs auto-merge covers all meet the merge requirements: auto-merge is on
   * for its GitHub-native stack, and the viewed PR's merge box marks it in the range (`autoMergeRange`). Absent until that
   * merge box arrives.
   */
  willMergeWhenReady: z.optional(z.boolean()),
});

export type StackEntry = z.infer<typeof stackEntrySchema>;

export const stackSchema = z.object({
  /** The viewed PR's own line, ordered from the PR closest to trunk (index 0) to the top of the stack. */
  entries: z.array(stackEntrySchema),
  /**
   * The PRs that branch off the line, each with the entry it branches from (`parentNumber`: an entry of the line, or
   * another fork). Only Graphite's comment names them; GitHub's own stack is one line.
   */
  forks: z.array(stackEntrySchema),
  /** Index of the PR being viewed in `entries`. */
  currentIndex: z.number(),
  trunk: z.string(),
  /**
   * Where the ordering came from: GitHub's own stack, Graphite's comment, or, with neither, the branches of the author's
   * open PRs ('branches'); 'none' means a single, unstacked PR.
   */
  source: z.enum(['native', 'graphite-comment', 'branches', 'none']),
  /**
   * The PRs a search listed that the first chunk of a stack the branches make has not asked about yet, how many off each
   * entry they sit on: the whole stack (`pr.fetchStack` with `whole`) has them. Absent when there are none.
   */
  pending: z.optional(z.array(z.object({ parentNumber: z.number(), count: z.number() }))),
});

export type Stack = z.infer<typeof stackSchema>;

/** GitHub's eight reactions, in the order its reaction picker offers them. */
export const REACTION_CONTENTS = ['THUMBS_UP', 'THUMBS_DOWN', 'LAUGH', 'HOORAY', 'CONFUSED', 'HEART', 'ROCKET', 'EYES'] as const;

export type ReactionContent = (typeof REACTION_CONTENTS)[number];

/**
 * One of the reactions a comment has: how many gave it, whether the viewer is one of them, and the others who did by
 * login, in GitHub's order, as many as GitHub names (ten at most on its conversation page, the rest only counted).
 */
export const reactionSchema = z.object({ content: z.enum(REACTION_CONTENTS), count: z.number(), viewerHasReacted: z.boolean(), reactors: z.array(z.string()) });

export type Reaction = z.infer<typeof reactionSchema>;

/**
 * GitHub's reasons for hiding a comment (its classifiers), in the order its Hide menu offers them: its bundle, 2026-11-16
 * (docs/research/github-web-mutations.md, Hiding comments).
 */
export const HIDE_REASONS = ['SPAM', 'ABUSE', 'OFF_TOPIC', 'OUTDATED', 'DUPLICATE', 'RESOLVED', 'LOW_QUALITY'] as const;

export type HideReason = (typeof HIDE_REASONS)[number];

/** What a comment the viewer can react to has. */
const reactable = {
  /** GitHub's node id for it (`IC_…`, `PRR_…`, `PRRC_…`), which a reaction names; null where GitHub's page offers no way to react. */
  subjectId: z.nullable(z.string()),
  /** Only the reactions someone gave, in GitHub's order. */
  reactions: z.array(reactionSchema),
};

/** What a comment the viewer may edit or delete has. */
const editable = {
  /**
   * The comment's Markdown as GitHub keeps it, which an edit starts from, where GitHub lets the viewer edit the comment;
   * absent where it does not.
   */
  editableMarkdown: z.optional(z.string()),
  /**
   * The version of the comment GitHub's own page sends with an edit of it, by which GitHub refuses an edit made over a
   * newer one; absent where the page does not give it, or the viewer may not edit the comment.
   */
  bodyVersion: z.optional(z.string()),
  /**
   * The viewer's own comment, which GitHub lets them delete; absent on anyone else's, even where GitHub would let the
   * viewer delete it as the repository's admin.
   */
  deletable: z.optional(z.boolean()),
};

/** What else a comment's ⋯ menu offers, as GitHub's does. */
const menuable = {
  /**
   * The comment's Markdown as GitHub keeps it, which Copy Markdown copies and Quote reply and Reference in new issue quote;
   * absent where the page did not give it.
   */
  markdown: z.optional(z.string()),
  /** Hidden (minimized), with GitHub's reason, null where the page did not say which; absent where it is not. */
  hidden: z.optional(z.object({ reason: z.nullable(z.enum(HIDE_REASONS)) })),
  /** GitHub lets the viewer hide it; absent where it does not. */
  hideable: z.optional(z.boolean()),
  /** GitHub lets the viewer unhide it once hidden; absent where it does not. */
  unhideable: z.optional(z.boolean()),
  /** Someone else's, which GitHub offers the viewer to report; absent on the viewer's own. */
  reportable: z.optional(z.boolean()),
};

export const reviewThreadSchema = z.object({
  id: z.string(),
  path: z.string(),
  /** Line in the new file (RIGHT) or old file (LEFT); null when outdated beyond the current diff. */
  line: z.nullable(z.number()),
  startLine: z.nullable(z.number()),
  side: z.enum(['LEFT', 'RIGHT']),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  diffHunk: z.string(),
  comments: z.array(z.object({ id: z.string(), author: userRefSchema, bodyHtml: z.string(), createdAt: z.string(), url: z.string(), ...reactable, ...editable, ...menuable })),
});

export type ReviewThread = z.infer<typeof reviewThreadSchema>;

export const timelineItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('comment'),
    id: z.string(),
    author: userRefSchema,
    bodyHtml: z.string(),
    createdAt: z.string(),
    url: z.string(),
    /** Edited since it was posted, as GitHub's conversation marks it in its header ("edited", "edited by mona"); absent where it was not. */
    edited: z.optional(z.boolean()),
    ...reactable,
    ...editable,
    ...menuable,
  }),
  z.object({
    kind: z.literal('review'),
    id: z.string(),
    author: userRefSchema,
    state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING']),
    bodyHtml: z.string(),
    createdAt: z.string(),
    url: z.string(),
    /** Thread ids opened by this review, so the UI can link review → threads. */
    threadIds: z.array(z.string()),
    /** Its summary edited since it was posted, as GitHub's conversation marks it in its header; absent where it was not. */
    edited: z.optional(z.boolean()),
    ...reactable,
    ...editable,
    ...menuable,
  }),
  z.object({
    kind: z.literal('commit'),
    id: z.string(),
    oid: z.string(),
    abbreviatedOid: z.string(),
    messageHeadline: z.string(),
    author: z.nullable(userRefSchema),
    committedAt: z.string(),
    url: z.string(),
  }),
  z.object({ kind: z.literal('force-push'), id: z.string(), actor: z.nullable(userRefSchema), createdAt: z.string(), beforeOid: z.string(), afterOid: z.string() }),
  z.object({ kind: z.literal('review-requested'), id: z.string(), actor: z.nullable(userRefSchema), requested: userRefSchema, createdAt: z.string() }),
  z.object({ kind: z.enum(['ready-for-review', 'converted-to-draft', 'merged', 'closed', 'reopened']), id: z.string(), actor: z.nullable(userRefSchema), createdAt: z.string() }),
]);

export type TimelineItem = z.infer<typeof timelineItemSchema>;

export const changedFileSchema = z.object({
  path: z.string(),
  previousPath: z.nullable(z.string()),
  status: z.enum(['added', 'removed', 'modified', 'renamed', 'copied', 'changed']),
  additions: z.number(),
  deletions: z.number(),
  /** Unified diff hunks for this file, rebuilt from GitHub's diff lines; null when GitHub sent none (`withheld` says why). */
  patch: z.nullable(z.string()),
  /**
   * Why GitHub sent no lines for a file that has some: it calls the file `binary`, which no diff shows, or it held them
   * back (`held-back`): a generated file (a lockfile, or one marked linguist-generated) whatever its size, one too big,
   * and every deleted file, which GitHub marks too big. GitHub's own page loads those lines when asked
   * (page_data/diff_entry_lines). Null when the lines came, or there are none.
   */
  withheld: z.nullable(z.enum(['binary', 'held-back'])),
  /** Whether GitHub says the file is generated (its diff entry's `newTreeEntry.isGenerated`). */
  generated: z.boolean(),
  viewerViewedState: z.enum(['VIEWED', 'UNVIEWED', 'DISMISSED']),
  blobUrl: z.string(),
});

export type ChangedFile = z.infer<typeof changedFileSchema>;

export const prDetailSchema = z.extend(prSummarySchema, {
  bodyHtml: z.string(),
  /** The description's reactions; a reaction names the description by the PR's own id. */
  descriptionReactions: z.array(reactionSchema),
  /** GitHub's permalink to the description (`…/pull/<n>#issue-<id>`); null when the conversation names none. */
  descriptionUrl: z.nullable(z.string()),
  /**
   * The description's Markdown as GitHub keeps it, which its menu copies and quotes; absent where the page did not give it
   * (its menu's Copy Markdown, or page_data/description where that was asked).
   */
  descriptionMarkdown: z.optional(z.string()),
  /**
   * The description's Markdown as GitHub keeps it, which editing it starts from, where GitHub lets the viewer edit it (as
   * it lets them edit the title, `viewerCanUpdate`); absent where it does not, or the page did not give it.
   */
  editableDescription: z.optional(z.string()),
  headOid: z.string(),
  baseOid: z.string(),
  /** The repository the head branch is in (a fork's, for a PR from one); null where GitHub does not name it (a deleted fork). */
  headRepository: z.nullable(repoRefSchema),
  assignees: z.array(userRefSchema),
  viewerCanUpdate: z.boolean(),
  viewerDidAuthor: z.boolean(),
  timeline: z.array(timelineItemSchema),
  threads: z.array(reviewThreadSchema),
  files: z.array(changedFileSchema),
  stack: stackSchema,
  defaultMergeMethod: mergeMethodSchema,
  allowedMergeMethods: z.array(mergeMethodSchema),
  viewerCanMerge: z.boolean(),
  viewerCanEnableAutoMerge: z.boolean(),
  /**
   * What GitHub's merge box says about the branches of the PR's native stack, the first that applies in its order: this
   * PR's conflicts, conflicts in the stack up to it, a branch up to it that diverged and must be rebased, or a stack
   * behind its base branch (`baseRefName`), which a rebase brings up to date. Null when none applies. `viewerCanRebase`
   * is whether GitHub offers the viewer its "Rebase stack".
   */
  stackSection: z.nullable(
    z.object({ kind: z.enum(['current-conflicts', 'conflicts', 'rebase-required', 'rebase-optional']), baseRefName: z.string(), viewerCanRebase: z.boolean() }),
  ),
  /**
   * How many approving reviews the branch rules require, as the merge box counts them (merge-box.ts), 0 where it does not
   * say; absent where the page has not been told (the inbox's row standing in for the merge box).
   */
  numReviewsRequired: z.optional(z.number()),
  /** Required checks only, derived from `isRequired`; empty when the repo has no required checks. */
  requiredCheckNames: z.array(z.string()),
  unresolvedThreadCount: z.number(),
});

export type PrDetail = z.infer<typeof prDetailSchema>;

/** A changed file the way GitHub lists it, before its diff arrives. */
export const changedFileSummarySchema = z.omit(changedFileSchema, { patch: true, previousPath: true, withheld: true, generated: true });

export type ChangedFileSummary = z.infer<typeof changedFileSummarySchema>;

/**
 * What a changed file's diff adds to its summary: the patch (or why GitHub sent none), whether the file is generated, and
 * the path it had before a rename or copy.
 */
export const changedFileDiffSchema = z.pick(changedFileSchema, { patch: true, previousPath: true, withheld: true, generated: true });

export type ChangedFileDiff = z.infer<typeof changedFileDiffSchema>;

/**
 * The PR page, stage by stage: each is loaded on its own (`pr.fetch<Stage>`, src/lib/github-web/pr-stages.ts) and
 * rendered as soon as it arrives. Together they make a PrDetail.
 */
export const prStagesSchema = z.object({
  /** The PR page's HTML with its file and line counts: everything the header and the description need. */
  header: z.extend(
    z.pick(prDetailSchema, {
      id: true,
      repo: true,
      number: true,
      title: true,
      url: true,
      author: true,
      state: true,
      isDraft: true,
      createdAt: true,
      updatedAt: true,
      mergedAt: true,
      headRefName: true,
      baseRefName: true,
      additions: true,
      deletions: true,
      changedFiles: true,
      commentCount: true,
      nativeStack: true,
      bodyHtml: true,
      descriptionReactions: true,
      descriptionUrl: true,
      descriptionMarkdown: true,
      editableDescription: true,
      headOid: true,
      headRepository: true,
      viewerCanUpdate: true,
      viewerDidAuthor: true,
    }),
    {
      viewerLogin: z.string(),
      /**
       * Where the page shows a stack coming from (GitHub's own, Graphite's comment, or likely the branches, for a PR on a
       * branch other than the repository's default); the `stack` stage has the final word.
       */
      stackSource: stackSchema.shape.source,
    },
  ),
  activity: z.pick(prDetailSchema, { timeline: true }),
  /** Every changed file, and the diffs GitHub sent along with the list; the others come a batch at a time (`pr.fetchFileDiffs`). */
  files: z.object({ baseOid: z.string(), files: z.array(changedFileSummarySchema), diffs: z.record(z.string(), changedFileDiffSchema) }),
  threads: z.pick(prDetailSchema, { threads: true, unresolvedThreadCount: true }),
  mergeBox: z.extend(
    z.pick(prDetailSchema, {
      mergeStatus: true,
      reviewers: true,
      reviewDecision: true,
      viewerCanMerge: true,
      viewerCanEnableAutoMerge: true,
      allowedMergeMethods: true,
      defaultMergeMethod: true,
      autoMerge: true,
      isInMergeQueue: true,
      stackSection: true,
      numReviewsRequired: true,
    }),
    {
      /** The PRs of its native stack, by number, that GitHub merges once they all meet the merge requirements, auto-merge being on for the stack; the stack card marks them. */
      autoMergeRange: z.optional(z.array(z.number())),
    },
  ),
  checks: z.extend(z.pick(prDetailSchema, { ci: true, requiredCheckNames: true }), {
    /** Why the checks list is empty when it is (GitHub answered 404, or sent no rows): the card shows it, so an empty card is never a mystery. */
    emptyReason: z.nullable(z.string()),
  }),
  stack: z.pick(prDetailSchema, { stack: true }),
  meta: z.pick(prDetailSchema, { labels: true, assignees: true }),
});

export type PrStages = z.infer<typeof prStagesSchema>;

export type PrStage = keyof PrStages;

export const viewSchema = z.object({
  id: z.string(),
  name: z.string(),
  /**
   * GitHub search query, e.g. "is:open is:pr review-requested:@me". `@me` is allowed. With a `filter`, compiled from it
   * and `repos` whenever the view is saved.
   */
  query: z.string(),
  /**
   * Graphite's form of the section's filter, edited row by row; absent for a hand-written query. Read when used: graphite.ts
   * reaches this module (through views.ts) before it has defined the filter's schema.
   */
  filter: z.optional(z.lazy(() => graphiteFilterSchema)),
  /** The repositories the view searches instead of the inbox's (absent or empty: the inbox's). */
  repos: z.optional(z.array(repoRefSchema)),
  limit: z.optional(z.number()),
  collapsed: z.optional(z.boolean()),
});

export type View = z.infer<typeof viewSchema>;

export const viewResultSchema = z.object({
  view: viewSchema,
  prs: z.array(prSummarySchema),
  totalCount: z.number(),
  fetchedAt: z.string(),
  /**
   * Why the section has no rows: GitHub would not run its search (in GitHub's words, such as "The search query contains
   * invalid syntax.") or the request failed. `query` is what GitHub was asked: the search, scope and all, or
   * `inbox:<filter>` for one of GitHub's own sections.
   */
  error: z.optional(z.object({ message: z.string(), query: z.string() })),
});

export type ViewResult = z.infer<typeof viewResultSchema>;

/**
 * An emoji a comment box suggests after a `:`, as GitHub's list has it: one of Unicode's, typed as its character, or one
 * of GitHub's own (`shipit`, `octocat`), typed as `:name:` and shown as its image.
 */
export const emojiSchema = z.union([z.object({ name: z.string(), character: z.string() }), z.object({ name: z.string(), imageUrl: z.string() })]);

export type Emoji = z.infer<typeof emojiSchema>;

/**
 * Someone a comment box suggests after an `@`, as GitHub's list for the pull request has them: a user, by login, with the
 * name they gave (empty when none) and whether they take part in the pull request, or a team, `login` being its
 * `org/slug`, with its description (empty when none).
 */
export const mentionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), login: z.string(), name: z.string(), participant: z.boolean() }),
  z.object({ kind: z.literal('team'), login: z.string(), description: z.string() }),
]);

export type Mention = z.infer<typeof mentionSchema>;

/** One of the viewer's saved replies, as GitHub lists them for a comment box: its title, and the Markdown it puts in. */
export const savedReplySchema = z.object({ title: z.string(), body: z.string() });

export type SavedReply = z.infer<typeof savedReplySchema>;

/**
 * What merging a GitHub-native stack waits on (src/lib/stack-merges.ts), as the PR page's own readers find it: for each PR
 * the merge merges, bottom first, its state, base branch (merging one at a time, the lowest open PR merges once it is on
 * the trunk), head commit, checks (and which are required), and GitHub's verdict on merging it with the open PRs below
 * it, its own `stack_mergeability` (`status`, its effectiveEntryStatus: READY when it can; `mergeState`, its merge
 * requirements' state: MERGEABLE, MERGEABLE_IF_STATUSES_PASS, …; each null where GitHub gave none; for a PR in no native
 * stack, merged alone or one at a time, its merge box's instead; DRAFT for a draft); and what the merge box of the PR
 * the stack merges from says of it: its merge status and the section about the stack's branches.
 */
export const stackReadinessSchema = z.object({
  mergeStatus: mergeStatusSchema,
  stackSection: prDetailSchema.shape.stackSection,
  prs: z.array(
    z.object({
      number: z.number(),
      state: prSummarySchema.shape.state,
      baseRefName: z.string(),
      headOid: z.string(),
      ci: ciSummarySchema,
      requiredCheckNames: z.array(z.string()),
      verdict: z.object({ status: z.nullable(z.string()), mergeState: z.nullable(z.string()) }),
    }),
  ),
});

export type StackReadiness = z.infer<typeof stackReadinessSchema>;
