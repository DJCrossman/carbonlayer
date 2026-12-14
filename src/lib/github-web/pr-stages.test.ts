import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod/mini';
import { prStagesSchema, type PrStage, type PrStages } from '../model';
import { readRpcRequest } from '../rpc';
import { DEFAULT_SETTINGS } from '../settings';
import { handleRpc } from './index';
import { SIGNED_OUT } from './session';

vi.mock(import('../settings'), async (original) => ({ ...(await original()), getSettings: vi.fn(async () => DEFAULT_SETTINGS) }));

let requests: string[];
beforeEach(() => {
  requests = serveGitHub();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the PR page in stages', () => {
  it.each([
    ['header', ['page', 'tab_counts', 'diffstat']],
    ['activity', ['page', 'threads']],
    ['files', ['base_comparison_info']],
    ['threads', ['threads', 'base_comparison_info', 'page', 'tab_counts']],
    ['mergeBox', ['page', 'merge_box', 'review_requests']],
    ['checks', ['page', 'tab_counts', 'diffstat', 'status_checks', 'actions']],
    // Without GitHub's stack or Graphite's comment, the open PRs on its head branch (none); it is on the default branch.
    ['stack', ['page', 'tab_counts', 'diffstat', 'pulls/search base:fix']],
    ['meta', ['labels', 'assignees']],
  ] as const)('%s asks GitHub for %j', async (stage, asked) => {
    await loadStage(stage);
    expect(requests.toSorted()).toEqual([...asked].sort());
  });

  it('fetches the page once for all the stages that read it, and each other route once', async () => {
    await Promise.all(STAGES.map((stage) => loadStage(stage)));
    expect(requests.toSorted()).toEqual(
      ['page', 'tab_counts', 'diffstat', 'threads', 'base_comparison_info', 'merge_box', 'review_requests', 'status_checks', 'actions', 'labels', 'assignees', 'pulls/search base:fix'].sort(),
    );
  });

  it('puts the header together from the page and its counts, with the description and its reactions as the conversation renders them', async () => {
    expect(await loadStage('header')).toMatchObject({
      id: 'PR_1',
      title: 'Fix the widget',
      state: 'OPEN',
      viewerLogin: 'ana',
      viewerDidAuthor: false,
      bodyHtml: '<p>The description</p>',
      descriptionReactions: [{ content: 'HOORAY', count: 3, viewerHasReacted: true }],
      additions: 3,
      deletions: 1,
      changedFiles: 2,
      updatedAt: '2026-10-02T00:00:00Z',
      stackSource: 'none',
    });
  });

  it('lists the files with the diffs GitHub sent along, and fetches the others by path', async () => {
    const files = await loadStage('files');
    expect(files.files.map((file) => file.path)).toEqual(['a.ts', 'b.ts']);
    expect(Object.keys(files.diffs)).toEqual(['a.ts']);
    expect(await call('pr.fetchFileDiffs', { repo, number: 1, paths: ['b.ts'] })).toEqual({ 'b.ts': { patch: '@@ -0,0 +1,1 @@\n+x', previousPath: null, withheld: null, generated: false } });
    expect(requests).toEqual(['base_comparison_info', 'diff_entries']);
  });

  it('places the threads with the comparison and links the activity’s review to them', async () => {
    const [threads, activity] = await Promise.all([loadStage('threads'), loadStage('activity')]);
    expect(threads).toMatchObject({ threads: [{ id: '7', path: 'a.ts', line: 2 }], unresolvedThreadCount: 1 });
    expect(activity.timeline).toMatchObject([{ kind: 'review', threadIds: ['7'] }]);
  });

  it('asks GitHub again every time the stages load: the page decides when they are fresh', async () => {
    await Promise.all(STAGES.map((stage) => loadStage(stage)));
    requests.length = 0;
    await Promise.all(STAGES.map((stage) => loadStage(stage)));
    // The Actions list is kept per head commit for 5 minutes.
    expect(requests.toSorted()).toEqual(['page', 'tab_counts', 'diffstat', 'threads', 'base_comparison_info', 'merge_box', 'review_requests', 'status_checks', 'labels', 'assignees', 'pulls/search base:fix'].sort());
  });

  it('asks GitHub again after a write rather than sharing a request made before it', async () => {
    await loadStage('header');
    const served = vi.mocked(fetch).getMockImplementation();
    assert.isDefined(served);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('/o/r/pull/1')) await held;
      return served(url, init);
    });
    requests.length = 0;
    const before = loadStage('activity');
    await call('pr.comment', { prId: 'PR_1', body: 'Thanks' });
    const after = loadStage('activity');
    release();
    await Promise.all([before, after]);
    expect(requests.filter((request) => request === 'page')).toHaveLength(2);
  });

  it("assigns with the token of the sidebar's assignees form, by user id from GitHub's assignees menu, an empty field first", async () => {
    await loadStage('header');
    requests.length = 0;
    await call('pr.modifyAssignees', { prId: 'PR_1', add: ['cy'], remove: ['bo'] });
    expect(requests).toEqual(['issues/1/show_partial', 'POST issues/1/assignees']);
    expect(fetch).toHaveBeenCalledWith('/o/r/issues/1/show_partial?partial=issues%2Fsidebar%2Fassignees_menu_content', expect.anything());
    const [url, init] = vi.mocked(fetch).mock.calls.find(([, sent]) => sent?.method === 'POST') ?? [];
    expect([new URL(String(url)).pathname, [...new URLSearchParams(String(init?.body))]]).toEqual([
      '/o/r/issues/1/assignees',
      [
        ['_method', 'put'],
        ['authenticity_token', 'assignees-token'],
        ['issue[user_assignee_ids][]', ''],
        ['issue[user_assignee_ids][]', '3'],
      ],
    ]);
  });

  it('leaves a side card empty when GitHub has no such route, and fails its stage on anything else', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    requests = serveGitHub({ status_checks: 404 });
    expect(await loadStage('checks')).toMatchObject({ ci: { state: 'NONE', checks: [] } });
    requests = serveGitHub({ status_checks: 502 });
    await expect(loadStage('checks')).rejects.toThrow('GitHub answered 502');
  });

  it('says the checks card is empty because GitHub answered 404', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    requests = serveGitHub({ status_checks: 404 });
    expect(await loadStage('checks')).toMatchObject({ ci: { checks: [] }, emptyReason: 'GitHub answered 404 for page_data/status_checks' });
  });

  it('says the checks card is empty because GitHub sent no check rows, naming what it sent', async () => {
    requests = serveGitHub({}, 'ana', { status_checks: { statusRollup: { combinedState: 'PASSED', summary: [] }, statusChecks: [] } });
    expect(await loadStage('checks')).toMatchObject({ ci: { checks: [] }, emptyReason: 'GitHub sent no checks (keys: statusRollup, statusChecks)' });
  });

  it("adds a failed run of GitHub's own Copilot review, from the Actions list of the header's branch, to the checks", async () => {
    requests = serveGitHub({}, 'ana', {
      actions: `<ul><li aria-label="failed: Run 2557 of Copilot. Running Copilot Code Review"><a href="https://github.com/o/r/actions/runs/31">Running Copilot Code Review</a><relative-time datetime="2026-10-12T19:43:25.000Z"></relative-time></li></ul>`,
    });
    const { ci } = await loadStage('checks');
    expect(ci.state).toBe('FAILURE');
    expect(ci.checks.map((check) => [check.name, check.state])).toEqual([
      ['build', 'SUCCESS'],
      ['Copilot / Running Copilot Code Review', 'FAILURE'],
    ]);
    expect(fetch).toHaveBeenCalledWith('/o/r/actions?query=branch%3Afix+event%3Adynamic', expect.anything());
    expect(requests).toContain('actions/runs/31');
  });

  it.each([
    ['mergeBox', 'merge_box', { pullRequest: { mergeStateStatus: 7 } }, /expected string, received number[\s\S]*pullRequest\.mergeStateStatus/],
    ['checks', 'status_checks', { statusChecks: [{ displayName: 'build', state: 1 }] }, /expected string, received number[\s\S]*statusChecks\[0\]\.state/],
    ['threads', 'threads', { threads: [{ isResolved: false }] }, /threads\[0\]\.id/],
  ] as const)('fails the %s stage, for its Retry, when GitHub sends page_data/%s in another shape, naming the endpoint', async (stage, route, answer, issue) => {
    requests = serveGitHub({}, 'ana', { [route]: answer });
    const failure = loadStage(stage);
    await expect(failure).rejects.toThrow(`/o/r/pull/1/page_data/${route} did not match: `);
    await expect(failure).rejects.toThrow(issue);
  });

  it("offers the description's Markdown, from its Copy Markdown, to a viewer GitHub lets edit the title, and to nobody else", async () => {
    const answer = (canEditTitle: boolean) => async (url: string) => {
      if (url.endsWith('/tab_counts') || url.endsWith('/diffstat')) return Response.json({});
      const layout = { pullRequest: { id: 1, relayId: 'PR_1', number: 1, title: 'T', state: 'OPEN', baseBranch: 'main', headBranch: 'fix', headSha: 'h', createdTime: '2026-10-01T00:00:00Z' }, user: { canEditTitle } };
      return new Response(
        `<html><head><meta name="user-login" content="ana"></head><body>
          <script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({ payload: { pullRequestsLayoutRoute: layout } })}</script>
          <div class="TimelineItem"><div id="pullrequest-1" class="timeline-comment js-comment">
            <div class="timeline-comment-actions"><clipboard-copy role="menuitem" value="The **description**">Copy Markdown</clipboard-copy></div>
            <div class="comment-body"><p>The <strong>description</strong></p></div></div></div>
        </body></html>`,
        { headers: { 'content-type': 'text/html' } },
      );
    };
    vi.stubGlobal('fetch', vi.fn(answer(true)));
    expect(await loadStage('header')).toMatchObject({ viewerCanUpdate: true, bodyHtml: '<p>The <strong>description</strong></p>', editableDescription: 'The **description**' });
    vi.stubGlobal('fetch', vi.fn(answer(false)));
    const header = await loadStage('header');
    expect(header.viewerCanUpdate).toBe(false);
    expect(header).not.toHaveProperty('editableDescription');
  });

  it("offers page_data/description's Markdown where the conversation renders no description", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/page_data/description')) return Response.json({ bodyHtml: '<p>From the route</p>', body: 'From the route' });
        if (url.endsWith('/tab_counts') || url.endsWith('/diffstat')) return Response.json({});
        const layout = { pullRequest: { id: 1, relayId: 'PR_1', number: 1, title: 'T', state: 'OPEN', baseBranch: 'main', headBranch: 'fix', headSha: 'h', createdTime: '2026-10-01T00:00:00Z' }, user: { canEditTitle: true } };
        return new Response(
          `<html><head><meta name="user-login" content="ana"></head><body><script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({ payload: { pullRequestsLayoutRoute: layout } })}</script></body></html>`,
          { headers: { 'content-type': 'text/html' } },
        );
      }),
    );
    expect(await loadStage('header')).toMatchObject({ bodyHtml: '<p>From the route</p>', editableDescription: 'From the route' });
  });

  it.each([
    [true, 'The **description**'],
    [false, undefined],
  ])("takes the description's Markdown from its Copy Markdown where the menu has it, asking page_data/description nothing (may edit: %s)", async (canEditTitle, editable) => {
    const asked = serveDescription({ canEditTitle, menu: true, body: 'From the route' });
    const header = await loadStage('header');
    expect(header.descriptionMarkdown).toBe('The **description**');
    expect(header.editableDescription).toBe(editable);
    expect(asked).not.toContain('description');
  });

  it("asks page_data/description for the Markdown of a description the viewer may edit where its menu gives none", async () => {
    const asked = serveDescription({ canEditTitle: true, menu: false, body: 'From the route' });
    expect(await loadStage('header')).toMatchObject({ bodyHtml: '<p>The <strong>description</strong></p>', descriptionMarkdown: 'From the route', editableDescription: 'From the route' });
    expect(asked).toContain('description');
  });

  it('asks page_data/description nothing for a viewer who may not edit the description, its menu giving no Markdown', async () => {
    const asked = serveDescription({ canEditTitle: false, menu: false, body: 'From the route' });
    const header = await loadStage('header');
    expect(header).not.toHaveProperty('descriptionMarkdown');
    expect(header).not.toHaveProperty('editableDescription');
    expect(asked).not.toContain('description');
  });

  it("says so, for a report, where neither the menu nor page_data/description gives the Markdown of a description the viewer may edit", async () => {
    serveDescription({ canEditTitle: true, menu: false, body: null });
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const header = await loadStage('header');
    expect(header).not.toHaveProperty('editableDescription');
    expect(debug).toHaveBeenCalledWith('[gg]', expect.stringContaining("neither its menu's Copy Markdown nor page_data/description's body"), 'o/r#1');
  });

  it("names the repository the head branch is in, a fork's for a PR from one, and none where GitHub names none", async () => {
    const answer = (head: object) => async (url: string) => {
      if (url.endsWith('/tab_counts') || url.endsWith('/diffstat') || url.endsWith('/page_data/description')) return Response.json({});
      const layout = { pullRequest: { id: 1, relayId: 'PR_1', number: 1, title: 'T', state: 'OPEN', baseBranch: 'main', headBranch: 'fix', headSha: 'h', createdTime: '2026-10-01T00:00:00Z', ...head }, user: {} };
      return new Response(
        `<html><head><meta name="user-login" content="ana"></head><body><script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({ payload: { pullRequestsLayoutRoute: layout } })}</script></body></html>`,
        { headers: { 'content-type': 'text/html' } },
      );
    };
    vi.stubGlobal('fetch', vi.fn(answer({ headRepositoryOwnerLogin: 'ana', headRepositoryName: 'r-fork' })));
    expect((await loadStage('header')).headRepository).toEqual({ owner: 'ana', name: 'r-fork' });
    vi.stubGlobal('fetch', vi.fn(answer({ headRepositoryOwnerLogin: null, headRepositoryName: null })));
    expect((await loadStage('header')).headRepository).toBeNull();
  });

  it("says a PR based on a branch other than the repository's default likely sits in a stack of branches, and one on the default none", async () => {
    const answer = (baseBranch: string) => async (url: string) => {
      if (url.endsWith('/tab_counts') || url.endsWith('/diffstat') || url.endsWith('/page_data/description')) return Response.json({});
      const layout = { pullRequest: { id: 1, relayId: 'PR_1', number: 1, title: 'T', state: 'OPEN', baseBranch, headBranch: 'fix', headSha: 'h', createdTime: '2026-10-01T00:00:00Z' }, repository: { id: 9, defaultBranch: 'main' }, user: {} };
      return new Response(
        `<html><head><meta name="user-login" content="ana"></head><body><script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({ payload: { pullRequestsLayoutRoute: layout } })}</script></body></html>`,
        { headers: { 'content-type': 'text/html' } },
      );
    };
    vi.stubGlobal('fetch', vi.fn(answer('bo/below')));
    expect((await loadStage('header')).stackSource).toBe('branches');
    vi.stubGlobal('fetch', vi.fn(answer('main')));
    expect((await loadStage('header')).stackSource).toBe('none');
  });

  it('finds the stack the branches make: a search on its head branch, the PR found confirmed by its header, a search on that one\'s, then its threads', async () => {
    requests = serveGitHub({}, 'ana', {
      'pulls/search base:fix': {
        payload: {
          pullsDashboardSurfaceContentRoute: {
            results: [{ id: 'PR_2', number: 2, title: 'PR 2', repoNameWithOwner: 'o/r', author: { displayLogin: 'cy' }, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z' }],
            totalCount: 1,
          },
        },
      },
      // #2 sits on #1's head branch.
      'pull/2/page_data/header': { pullRequest: { baseBranch: 'fix', headBranch: 'fix-more', headRepositoryOwnerLogin: 'o', headRepositoryName: 'r' } },
      'pull/2/page_data/threads': { threads: [] },
    });
    const { stack } = await loadStage('stack');
    expect(stack).toMatchObject({ source: 'branches', currentIndex: 0, trunk: 'main', forks: [] });
    expect(stack.entries.map((entry) => [entry.number, entry.parentNumber, entry.author?.login])).toEqual([
      [1, null, 'bo'],
      [2, 1, 'cy'],
    ]);
    expect(requests.toSorted()).toEqual(['diffstat', 'page', 'pull/2/page_data/header', 'pull/2/page_data/threads', 'pulls/search base:fix', 'pulls/search base:fix-more', 'tab_counts']);
  });

  it('answers a stack the branches make in two, the whole asking GitHub only what its first chunk left out', async () => {
    // Eight PRs on #1's head branch, which the search lists newest first, none on theirs.
    const children = [9, 8, 7, 6, 5, 4, 3, 2];
    requests = serveGitHub({}, 'ana', {
      'pulls/search base:fix': {
        payload: {
          pullsDashboardSurfaceContentRoute: {
            results: children.map((number) => ({ id: `PR_${number}`, number, title: `PR ${number}`, repoNameWithOwner: 'o/r', author: { displayLogin: 'cy' }, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-02T00:00:00Z' })),
            totalCount: children.length,
          },
        },
      },
      ...Object.fromEntries(
        children.flatMap((number) => [
          [`pull/${number}/page_data/header`, { pullRequest: { baseBranch: 'fix', headBranch: `fix-${number}`, headRepositoryOwnerLogin: 'o', headRepositoryName: 'r' } }],
          [`pull/${number}/page_data/threads`, { threads: [] }],
        ]),
      ),
    });
    const { stack: first } = await loadStage('stack');
    expect(first.entries.map((entry) => entry.number)).toEqual([1, 9]);
    expect(first.forks.map((fork) => fork.number)).toEqual([8, 7, 6, 5, 4]);
    expect(first.pending).toEqual([{ parentNumber: 1, count: 2 }]);
    // The PR's own page, and each of the six newest children's header, search and threads.
    const asked = requests.splice(0);
    const newest = children.slice(0, 6);
    expect(asked.toSorted()).toEqual(
      ['page', 'tab_counts', 'diffstat', 'pulls/search base:fix', ...newest.flatMap((number) => [`pull/${number}/page_data/header`, `pull/${number}/page_data/threads`, `pulls/search base:fix-${number}`])].sort(),
    );
    const { stack: whole } = prStagesSchema.shape.stack.parse(await call('pr.fetchStack', { repo, number: 1, whole: true }));
    expect(whole.entries.map((entry) => entry.number)).toEqual([1, 9]);
    expect(whole.forks.map((fork) => fork.number)).toEqual([8, 7, 6, 5, 4, 3, 2]);
    expect(whole).not.toHaveProperty('pending');
    // Only #3 and #2, which the first chunk left out; nothing it asked, the PR's own page neither.
    expect(requests.toSorted()).toEqual([3, 2].flatMap((number) => [`pull/${number}/page_data/header`, `pull/${number}/page_data/threads`, `pulls/search base:fix-${number}`]).sort());
  });

  it('asks a signed-out viewer to sign in from the header', async () => {
    requests = serveGitHub({}, '');
    await expect(loadStage('header')).rejects.toThrow(SIGNED_OUT);
  });
});

const repo = { owner: 'o', name: 'r' };
const STAGES: PrStage[] = ['header', 'activity', 'files', 'threads', 'mergeBox', 'checks', 'stack', 'meta'];

/** A request's result, answered the way the content script answers the app: read by its method's schemas, then handled. */
async function call(method: string, args: unknown): Promise<unknown> {
  const response = await handleRpc(readRpcRequest({ kind: 'gg-rpc', id: 'req', method, args }));
  if (!response.ok) throw new Error(response.error);
  return response.result;
}

/** A stage of o/r#1 by its method (`pr.fetchHeader`, …), its result read by the stage's schema the way the app reads it. */
async function loadStage<S extends PrStage>(stage: S): Promise<PrStages[S]> {
  // Each stage's schema, typed as reading that stage, so the answer comes out as `S`'s.
  const schemas: { [K in PrStage]: z.ZodMiniType<PrStages[K]> } = prStagesSchema.shape;
  return schemas[stage].parse(await call(`pr.fetch${stage.charAt(0).toUpperCase()}${stage.slice(1)}`, { repo, number: 1 }));
}

/**
 * github.com for PR o/r#1, recording each request as its page_data route (`page` for the page itself, `POST <route>`
 * for a write, `actions` for the branch's Actions list, `actions/runs/<id>` for a run's page, `reactions` for a reaction,
 * `issues/1/<route>` for the PR's issue: its sidebar's menus and forms, `pulls/search <qualifier>` for a search of the
 * dashboard's by its last qualifier, which lists nothing unless `answers` says, `pull/<n>/page_data/<route>` for another
 * PR's, #2 to #9). The PR is on the repository's default branch. `failing` answers a route
 * with that status instead, `answers` with that answer. Each call has a head commit of its own: what the Actions list
 * says about a commit is kept 5 minutes.
 */
function serveGitHub(failing: Record<string, number> = {}, viewer = 'ana', answers: Record<string, unknown> = {}): string[] {
  const asked: string[] = [];
  const headSha = String(++heads).padStart(40, '0');
  const layout = {
    pullRequest: {
      id: 1,
      relayId: 'PR_1',
      number: 1,
      title: 'Fix the widget',
      state: 'OPEN',
      author: { login: 'bo' },
      baseBranch: 'main',
      headBranch: 'fix',
      headRepositoryOwnerLogin: 'o',
      headRepositoryName: 'r',
      headSha,
      createdTime: '2026-10-01T00:00:00Z',
    },
    stack: null,
    repository: { id: 9, defaultBranch: 'main' },
  };
  const page = `<html><head><meta name="user-login" content="${viewer}"></head><body>
    <script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({ payload: { pullRequestsLayoutRoute: layout } })}</script>
    <div class="TimelineItem"><div id="pullrequest-1" class="timeline-comment"><div class="comment-body"><p>The description</p></div>
      <form class="js-pick-reaction" action="/o/r/reactions" method="post"><input type="hidden" name="authenticity_token" value="reaction-token"><input type="hidden" name="input[subjectId]" value="PR_1">
        <button name="input[content]" value="HOORAY unreact" class="social-reaction-summary-item js-reaction-group-button"><g-emoji alias="tada">🎉</g-emoji> 3</button></form></div></div>
    <div id="pullrequestreview-9"><div class="TimelineItem"><div class="TimelineItem-body"><a class="author">cy</a> left a comment <relative-time datetime="2026-10-02T00:00:00Z"></relative-time></div></div></div>
    <div id="partial-discussion-sidebar">
      <form class="js-issue-sidebar-form" action="/o/r/issues/1/set_milestone" method="post"><input type="hidden" name="authenticity_token" value="milestone-token"></form>
      <form class="js-issue-sidebar-form" action="/o/r/issues/1/assignees" method="post"><input type="hidden" name="_method" value="put"><input type="hidden" name="authenticity_token" value="assignees-token">
        <input type="hidden" name="issue[user_assignee_ids][]" value=""><input type="hidden" name="issue[user_assignee_ids][]" value="2"></form>
    </div>
  </body></html>`;
  const routes: Record<string, unknown> = {
    tab_counts: { filesChangedCount: 2, conversationCount: 3, unresolvedConversationCount: 1 },
    diffstat: { diffstat: { linesAdded: 3, linesDeleted: 1 } },
    threads: { threads: [{ id: '7', isResolved: false, pullRequestReviewId: 9, commentsData: { comments: [{ databaseId: 70, author: { login: 'cy' }, bodyHTML: '<p>nit</p>' }] } }] },
    base_comparison_info: {
      diffSummaries: [
        { path: 'a.ts', changeType: 'MODIFIED', linesAdded: 1, linesDeleted: 1, markersMap: { R2: { threads: [{ id: 7 }] } } },
        { path: 'b.ts', changeType: 'ADDED', linesAdded: 1 },
      ],
      diffContents: [{ path: 'a.ts', diffLines: [{ type: 'HUNK', text: '@@ -1,1 +1,1 @@' }, { type: 'DELETION', text: '-a' }, { type: 'ADDITION', text: '+b' }] }],
      comparison: { fullDiff: { baseOid: 'b', headOid: 'h' } },
    },
    diff_entries: [{ path: 'b.ts', diffLines: [{ type: 'HUNK', text: '@@ -0,0 +1,1 @@' }, { type: 'ADDITION', text: '+x' }] }],
    merge_box: { pullRequest: { mergeStateStatus: 'CLEAN' } },
    review_requests: { pendingReviewRequests: [], completedReviews: [] },
    status_checks: { statusChecks: [{ displayName: 'build', state: 'SUCCESS' }] },
    labels: { labels: [{ name: 'bug', color: 'd73a4a' }] },
    assignees: { assignees: [{ login: 'bo' }] },
    create_timeline_comment: {},
    resolve_thread: {},
    reactions: {},
    // GitHub's assignees menu, asked for as JSON: bo is assigned.
    'issues/1/show_partial': {
      users: [
        { id: 1, login: 'ana', name: 'Ana', avatar: '', selected: false, class: '' },
        { id: 2, login: 'bo', name: '', avatar: '', selected: true, class: '' },
        { id: 3, login: 'cy', name: 'Cy', avatar: '', selected: false, class: '' },
      ],
    },
    'issues/1/assignees': {},
    // No runs of GitHub's own dynamic workflows on the branch.
    actions: '<ul></ul>',
    ...answers,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const route =
        (url.startsWith('/pulls/search?') ? `pulls/search ${new URLSearchParams(url.split('?')[1]).get('q')?.split(' ').at(-1)}` : undefined) ??
        /\/o\/r\/(pull\/[2-9]\/page_data\/[a-z_]+)/.exec(url)?.[1] ??
        /\/o\/r\/(actions(?:\/runs\/\d+)?|reactions|issues\/1\/[a-z_]+)/.exec(url)?.[1] ?? /\/o\/r\/pull\/1(?:\/page_data\/([a-z_]+))?/.exec(url)?.[1] ?? 'page';
      asked.push(init?.method ? `${init.method} ${route}` : route);
      const status = failing[route];
      if (status) return Response.json({ error: 'Not Found' }, { status });
      if (route === 'page') return new Response(page, { headers: { 'content-type': 'text/html' } });
      // The Actions pages are HTML; a run's page names the commit it ran on, the head.
      if (route.startsWith('actions')) {
        return new Response(route === 'actions' ? String(routes.actions) : `<title>Running Copilot Code Review · o/r@${headSha}</title>`, { headers: { 'content-type': 'text/html' } });
      }
      if (route.startsWith('pulls/search')) return Response.json(routes[route] ?? { payload: { pullsDashboardSurfaceContentRoute: { results: [], totalCount: 0 } } });
      return route in routes ? Response.json(routes[route]) : Response.json({ error: 'Not Found' }, { status: 404 });
    }),
  );
  return asked;
}

/**
 * github.com for o/r#1 with a rendered description, its Markdown in the description's options menu or not, for a viewer
 * who may edit the title or not, page_data/description answering `body`; records each request as its route.
 */
function serveDescription({ canEditTitle, menu, body }: { canEditTitle: boolean; menu: boolean; body: string | null }): string[] {
  const asked: string[] = [];
  const layout = { pullRequest: { id: 1, relayId: 'PR_1', number: 1, title: 'T', state: 'OPEN', baseBranch: 'main', headBranch: 'fix', headSha: 'h', createdTime: '2026-10-01T00:00:00Z' }, user: { canEditTitle } };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      asked.push(/\/page_data\/([a-z_]+)/.exec(url)?.[1] ?? 'page');
      if (url.endsWith('/page_data/description')) return Response.json({ bodyHtml: '<p>From the route</p>', body });
      if (url.endsWith('/tab_counts') || url.endsWith('/diffstat')) return Response.json({});
      return new Response(
        `<html><head><meta name="user-login" content="ana"></head><body>
          <script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({ payload: { pullRequestsLayoutRoute: layout } })}</script>
          <div class="TimelineItem"><div id="pullrequest-1" class="timeline-comment js-comment">
            ${menu ? '<div class="timeline-comment-actions"><clipboard-copy role="menuitem" value="The **description**">Copy Markdown</clipboard-copy></div>' : ''}
            <div class="comment-body"><p>The <strong>description</strong></p></div></div></div>
        </body></html>`,
        { headers: { 'content-type': 'text/html' } },
      );
    }),
  );
  return asked;
}

/** The head commits serveGitHub has made up so far. */
let heads = 0;
