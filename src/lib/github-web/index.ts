// Answers the app's RPC requests with the user's github.com session: same-origin requests from the content
// script to the endpoints GitHub's own React UI uses (docs/research/github-web-*.md). No token, no api.github.com.
// The page's own cache (src/app/query-cache.tsx) decides when to ask again, so reads go to GitHub; only the reviewer,
// label and assignee pickers', the comment boxes' people and teams and saved replies, and `pr.fetch`'s are kept briefly
// here, and pr-stages.ts shares a request between the PR page's stages while it is on its way, and keeps what the first
// chunk of a stack was answered until its whole is asked for. Any successful write clears what is kept, and stops sharing
// the requests made before it.

import { z } from 'zod/mini';
import { savedReplySchema, type AssigneeCandidate, type LabelCandidate, type Mention, type PrDetail, type SavedReply } from '../model';
import type { RpcMethod, RpcMethods, RpcRequest, RpcResponse } from '../rpc';
import { getSettings } from '../settings';
import { expandedDiffLines } from './files';
import { branchesHeaderAnswer, branchesIn, enrichPull, fetchInbox, fetchViewPage } from './inbox';
import { assigneesMenu, labelsMenu } from './issue-sidebar';
import { mutations, proposedMergeCommit, pullRequestFor, rememberPullRequest } from './mutations';
import { fetchFileDiffs, fetchPrStage, forgetPrAnswers } from './pr-stages';
import { fetchPullRequestPage } from './pull-request';
import { listOrganizations } from './organizations';
import { organizationPeople } from './people';
import { pickableRepositories, topRepositories } from './repositories';
import { availableReviewersAnswer, reviewerCandidatesFrom, suggestedReviewersAnswer } from './reviews';
import { getJson, getPage, githubUser, politely, readAnswer, render, request } from './session';
import { graphiteStackComment, graphiteStackPlace } from './stack';
import { stackReadiness } from './stack-readiness';

export async function handleRpc<M extends RpcMethod>(request: RpcRequest<M>): Promise<RpcResponse> {
  try {
    if (!Object.hasOwn(handlers, request.method)) throw new Error(`Unknown request: ${String(request.method)}`);
    // The table is typed per method, so the handler for `M` takes `M`'s args.
    const handler: (args: RpcMethods[M]['args']) => Promise<RpcMethods[M]['result']> = handlers[request.method];
    const result = await handler(request.args);
    if (Object.hasOwn(mutations, request.method)) {
      for (const answers of Object.values(kept)) answers.clear();
      forgetPrAnswers();
    }
    return { kind: 'gg-rpc-result', id: request.id, ok: true, result };
  } catch (error) {
    return { kind: 'gg-rpc-result', id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const handlers: { [M in RpcMethod]: (args: RpcMethods[M]['args']) => Promise<RpcMethods[M]['result']> } = {
  'inbox.fetch': async ({ views }) => fetchInbox(views, (await getSettings()).inboxScope),
  'inbox.fetchMore': async ({ view, page }) => fetchViewPage(view, (await getSettings()).inboxScope, page),
  'inbox.enrich': async ({ prs }) => {
    const { mergeMethod } = await getSettings();
    // The viewer's own review is found by the login of the github.com page this script runs in.
    const viewerLogin = document.querySelector('meta[name="user-login"]')?.getAttribute('content') || null;
    // Three pull requests at a time, each up to four page_data requests.
    return politely(prs, 3, (pr) => enrichPull(pr, mergeMethod, viewerLogin));
  },
  'inbox.branches': ({ prs }) =>
    // Six pull requests at a time; one GitHub does not answer has no branches.
    politely(prs, 6, ({ repo, number }) =>
      getJson(`/${repo.owner}/${repo.name}/pull/${number}/page_data/header`, branchesHeaderAnswer)
        .then((header) => branchesIn(header, repo))
        .catch((error: unknown) => {
          console.debug('[gg]', `page_data/header for ${repo.owner}/${repo.name}#${number} failed; the row waits for its merge box to name its branches:`, error instanceof Error ? error.message : error);
          return null;
        }),
    ),
  'inbox.graphiteStacks': ({ prs }) =>
    // Three pull requests at a time, each its whole page (Graphite's comment is in the conversation): a page read gives
    // the place or none; one GitHub does not answer gives null, which the inbox asks about again.
    politely(prs, 3, ({ repo, number }) =>
      getPage(`/${repo.owner}/${repo.name}/pull/${number}`)
        .then((page) => ({ place: graphiteStackPlace(graphiteStackComment(page) ?? { entries: [], forks: [] }, number) }))
        .catch((error: unknown) => {
          console.debug('[gg]', `the page of ${repo.owner}/${repo.name}#${number} failed; the row shows no place in Graphite's stack:`, error instanceof Error ? error.message : error);
          return null;
        }),
    ),
  // The picker's answer is read where its envelope is looked for (repositoryCandidatesFrom).
  'repos.search': async ({ query, owner }) => pickableRepositories(query.trim(), owner ?? null, (path) => getJson(path, z.unknown())),
  'repos.top': ({ cursor }) => (cursor === undefined || cursor === null ? topRepositories() : topRepositories(cursor)),
  'orgs.list': () =>
    // Who is signed in is the github.com page's own business. The picker's answer is read by repositoryCandidatesFrom.
    listOrganizations({ json: (path) => getJson(path, z.unknown()), page: getPage }, document.querySelector('meta[name="user-login"]')?.getAttribute('content') || null),
  'orgs.people': ({ org }) => organizationPeople(org, getPage),
  'pr.fetch': async ({ repo, number, force }) => {
    const { mergeMethod } = await getSettings();
    const key = `pr:${repo.owner}/${repo.name}#${number}:${mergeMethod}`.toLowerCase();
    const detail = await cached(kept.pullRequests, key, 30_000, force, () => fetchPullRequestPage(repo, number));
    rememberPullRequest(detail);
    return detail;
  },
  // The PR page, a stage at a time; pr-stages.ts shares GitHub's answers between the stages that ask at once.
  'pr.fetchHeader': (args) => fetchPrStage('header', args),
  'pr.fetchActivity': (args) => fetchPrStage('activity', args),
  'pr.fetchFiles': (args) => fetchPrStage('files', args),
  'pr.fetchFileDiffs': (args) => fetchFileDiffs(args),
  'pr.fetchDiffLines': ({ repo, number, path, headOid, ranges }) => expandedDiffLines(`/${repo.owner}/${repo.name}/pull/${number}`, path, headOid, ranges),
  'pr.fetchThreads': (args) => fetchPrStage('threads', args),
  'pr.fetchMergeBox': (args) => fetchPrStage('mergeBox', args),
  'pr.fetchChecks': (args) => fetchPrStage('checks', args),
  'pr.fetchStack': (args) => fetchPrStage('stack', args),
  'pr.fetchMeta': (args) => fetchPrStage('meta', args),
  'pr.fetchStackReadiness': (args) => stackReadiness(args),
  'pr.reviewerCandidates': async ({ prId, query }) => {
    const { path } = pullRequestFor(prId);
    const q = query.trim();
    // The picker asks again after every pause in typing; what it asked in the last minute is answered from memory.
    const [available, suggested] = await Promise.all([
      cached(kept.availableReviewers, `${path}?q=${q}`, 60_000, false, () => getJson(`${path}/page_data/reviewers${q ? `?q=${encodeURIComponent(q)}` : ''}`, availableReviewersAnswer)),
      cached(kept.suggestedReviewers, path, 60_000, false, () => getJson(`${path}/page_data/suggested_reviewers`, suggestedReviewersAnswer)),
    ]);
    return reviewerCandidatesFrom(available, suggested, q);
  },
  'pr.labelCandidates': ({ prId }) => {
    const pull = pullRequestFor(prId);
    // The picker asks each time it opens; what it asked in the last minute is answered from memory.
    return cached(kept.labelCandidates, pull.path, 60_000, false, async () =>
      (await labelsMenu(pull)).labels.map(({ id, name, color, description }) => ({ id, name, color, description })),
    );
  },
  'pr.assigneeCandidates': ({ prId }) => {
    const pull = pullRequestFor(prId);
    return cached(kept.assigneeCandidates, pull.path, 60_000, false, async () =>
      (await assigneesMenu(pull)).map(({ login, name, avatar }) => ({ ...githubUser(login, avatar), name: name || null })),
    );
  },
  'pr.proposedMergeCommit': ({ prId, method }) => proposedMergeCommit(pullRequestFor(prId), method),
  'markdown.preview': async ({ text, prId }) => {
    // The fields GitHub's own comment box sends for a comment on a pull request (docs/research/github-web-mutations.md).
    const pull = pullRequestFor(prId);
    return {
      html: await render('/preview', {
        text,
        issue: pull.databaseId,
        repository: pull.repositoryDatabaseId,
        project: pull.databaseId,
        subject: String(pull.number),
        subject_type: 'PullRequest',
      }),
    };
  },
  'markdown.emojis': async () => {
    // GitHub's emoji by name, in its order: Unicode's as [image, character], GitHub's own as [image] alone
    // (docs/research/github-web-endpoints.md).
    const emojis = await getJson('/autocomplete/emojis_for_editor', z.record(z.string(), z.union([z.tuple([z.string(), z.string()]), z.tuple([z.string()])])));
    return Object.entries(emojis).map(([name, [imageUrl, character]]) => (character === undefined ? { name, imageUrl } : { name, character }));
  },
  'markdown.mentions': ({ prId }) => {
    // Everyone GitHub's comment box on the PR suggests after an `@`, in its order: the PR's participants, the other users,
    // then teams (docs/research/github-web-endpoints.md). It is the whole list, which every box on the page shares.
    const pull = pullRequestFor(prId);
    const [, owner = '', repository = ''] = pull.repoPath.split('/');
    return cached(kept.mentions, pull.path, 5 * 60_000, false, async () => {
      const suggestions = await getJson(
        `/suggestions/pull_request/${pull.databaseId}?${new URLSearchParams({ mention_suggester: '1', repository, user_id: owner })}`,
        z.array(
          z.discriminatedUnion('type', [
            z.object({ type: z.literal('user'), login: z.string(), name: z.string(), participant: z.boolean() }),
            z.object({ type: z.literal('team'), name: z.string(), description: z.string() }),
          ]),
        ),
      );
      return suggestions.map((suggestion) =>
        suggestion.type === 'user'
          ? { kind: 'user', login: suggestion.login, name: suggestion.name, participant: suggestion.participant }
          : { kind: 'team', login: suggestion.name, description: suggestion.description },
      );
    });
  },
  'markdown.savedReplies': () =>
    // The viewer's saved replies as GitHub's comment box on a pull request asks for them, through its verifiedFetchJSON,
    // which sends no `GitHub-Is-React` (docs/research/github-web-mutations.md, "Slash commands"): the same for every box and
    // PR. GitHub reads each one's title and body; any other field is left unread.
    cached(kept.savedReplies, 'pull_request', 5 * 60_000, false, async () =>
      readAnswer('/settings/replies', z.array(savedReplySchema), await (await request('/settings/replies?context=pull_request', 'application/json', { react: false })).json()),
    ),
  ...mutations,
};


/** Shares one in-flight or fresh load per key of `answers` for `ttlMs`; `force` reloads; failures are not kept. */
function cached<T,>(answers: Map<string, Kept<T>>, key: string, ttlMs: number, force: boolean | undefined, load: () => Promise<T>): Promise<T> {
  const hit = answers.get(key);
  if (!force && hit && hit.expiresAt > Date.now()) return hit.value;
  const value = load();
  answers.set(key, { expiresAt: Date.now() + ttlMs, value });
  value.catch(() => {
    if (answers.get(key)?.value === value) answers.delete(key);
  });
  return value;
}

interface Kept<T> {
  expiresAt: number;
  value: Promise<T>;
}

/**
 * What `cached` keeps, a map for each kind of answer: `pr.fetch`'s pull requests, the reviewer picker's two lists, the
 * people and teams the comment boxes suggest and the viewer's saved replies they offer, and the label and assignee
 * pickers' lists.
 */
const kept = {
  pullRequests: new Map<string, Kept<PrDetail>>(),
  availableReviewers: new Map<string, Kept<z.infer<typeof availableReviewersAnswer>>>(),
  suggestedReviewers: new Map<string, Kept<z.infer<typeof suggestedReviewersAnswer>>>(),
  mentions: new Map<string, Kept<Mention[]>>(),
  savedReplies: new Map<string, Kept<SavedReply[]>>(),
  labelCandidates: new Map<string, Kept<LabelCandidate[]>>(),
  assigneeCandidates: new Map<string, Kept<AssigneeCandidate[]>>(),
};
