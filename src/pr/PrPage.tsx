// The pull request page: header, stack, description, activity and every diff in one scroll, with status in
// a sticky sidebar and Graphite's keybindings. Everything comes through `source`, in stages (page-data.ts): the
// header first, then each part as its stage arrives, each with its own skeleton. Each mutation is shown optimistically
// where that matters (viewed, resolved, draft, auto-merge, reactions) and then reloads the stages it changed; an edited
// comment keeps its edit box until GitHub has the edit and its stage has loaded again.
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { postToParent } from '../app/bridge';
import { copyPullRequest } from '../app/copy-pull-request';
import type { DataSource, ReviewThreadDraft } from '../app/data-source';
import { fileAnchor, type AppRoute } from '../app/routes';
import { useSettings } from '../app/use-settings';
import { SIGNED_OUT } from '../lib/github-web/session';
import type { ChangedFile, PrDetail, PrStage, PrStages, ReactionContent, StackEntry } from '../lib/model';
import { STAGES_A_WRITE_CHANGES, type MergeCommit, type MergeMethod } from '../lib/rpc';
import type { Settings } from '../lib/settings';
import { NOT_READY_YET, askUntilGitHubIsReady, isUnderWay, mergeWhenReady, mergesLeftWithout, type StackMerge, type StackMergeRequest } from '../lib/stack-merges';
import { Avatar } from '../ui/Avatar';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { ProfileLink } from './ProfileLink';
import { RelativeTime } from '../ui/RelativeTime';
import { Skeleton } from '../ui/Skeleton';
import { showToast, ToastHost } from '../ui/Toast';
import { Activity } from './Activity';
import { AssigneesCard } from './Assignees';
import { useCheckReruns } from './check-reruns';
import { CommentEditor, CommentMenu, copyForViewer, CopyLink, EditButton, Markdown, type MenuItem } from './Comment';
import { quotableSelection, quoteReply } from './comment-menu';
import { CommentsDrawer } from './CommentsDrawer';
import { FilesSection, useFileReview } from './Files';
import { usePrKeybindings } from './keybindings';
import { LabelsCard } from './Labels';
import { MergeStackDialog } from './MergeStackDialog';
import { MergeWhenReadyDialog } from './MergeWhenReadyDialog';
import { nextActionFor, stackToMerge, type NextAction } from './next-action';
import { followLink, goToPr, openInNewTab, openOnGitHub } from './navigation';
import { prDetailFrom, prStageQuery, usePrPageData, type PrPageData } from './page-data';
import { MarkdownPreview, MentionList, SavedReplyList, StageError, Staged, StatePill, type CommentBox } from './primitives';
import { PrReactions, Reactions, type ChangedReactions } from './Reactions';
import { ReviewComposer, type ReviewEvent } from './ReviewComposer';
import { ReviewersCard } from './Reviewers';
import { ShortcutHelp, ShortcutLegend } from './ShortcutHelp';
import { Sidebar } from './Sidebar';
import { StackCard, StackSkeleton } from './StackCard';
import type { NoteActions } from './Threads';
import './page.css';

export function PrPage({ source, route }: { source: DataSource; route: Extract<AppRoute, { page: 'pr' }> }) {
  const { owner, name } = route.repo;
  const { settings, error } = useSettings(source);
  if (error) return <PrError message={error} />;
  // Another PR starts its stages over, and everything the page was doing on the last one.
  return <PrStagesView key={`${owner}/${name}#${route.number}`} source={source} route={route} settings={settings} />;
}

/**
 * The PR's stages as they arrive: a page skeleton until the header does, which only signing in can stop. The window's
 * title names the PR, by its number until its header comes.
 */
function PrStagesView({ source, route, settings }: { source: DataSource; route: Extract<AppRoute, { page: 'pr' }>; settings: Settings | null }) {
  const { data, reload } = usePrPageData(source, route.repo, route.number);
  const header = data.header;
  const prId = header.value?.id;
  // Every comment box on the page previews its Markdown the way GitHub renders it on this PR, suggests its people and
  // teams after an `@`, and offers the viewer's saved replies.
  const previewMarkdown = useCallback((text: string) => source.previewMarkdown(text, prId ?? ''), [source, prId]);
  const mentionList = useMemo(() => ({ prId: prId ?? '', load: () => source.listMentions(prId ?? '') }), [source, prId]);
  const title = header.value ? `${header.value.title} · #${header.value.number}` : `#${route.number}`;
  useEffect(() => {
    postToParent({ type: 'gg:title', title });
    if (window.parent === window) document.title = title;
  }, [title]);
  if (header.status === 'error' && header.error === SIGNED_OUT) return <PrError message={header.error} />;
  if (!header.value) {
    const retry = () => void reload(['header']).catch(() => {});
    return <PrSkeleton headerError={header.status === 'error' ? <StageError what="this pull request" error={header.error} onRetry={retry} /> : null} />;
  }
  // The settings are read in a moment, once a tab: a header the cache had waits for them rather than show the skeleton.
  if (!settings) return null;
  return (
    <MarkdownPreview value={previewMarkdown}>
      <MentionList value={mentionList}>
        <SavedReplyList value={source.listSavedReplies}>
          <PrView header={header.value} data={data} reload={reload} settings={settings} source={source} section={route.section} comment={route.comment} file={route.file} lines={route.lines} />
        </SavedReplyList>
      </MentionList>
    </MarkdownPreview>
  );
}

function PrView({
  header,
  data,
  reload,
  settings,
  source,
  section,
  comment,
  file,
  lines,
}: {
  header: PrStages['header'];
  data: PrPageData;
  reload: (stages: readonly PrStage[]) => Promise<void>;
  settings: Settings;
  source: DataSource;
  section: Extract<AppRoute, { page: 'pr' }>['section'];
  comment: Extract<AppRoute, { page: 'pr' }>['comment'];
  file: Extract<AppRoute, { page: 'pr' }>['file'];
  lines: Extract<AppRoute, { page: 'pr' }>['lines'];
}) {
  const [edits, setEdits] = useState((): PendingEdits => ({ viewed: {}, resolved: {}, isDraft: null, autoMerge: null, reactions: {} }));
  const queryClient = useQueryClient();
  const pr = useMemo(() => optimisticPr(prDetailFrom(header, data), edits), [header, data, edits]);
  const files = useFileReview(pr);
  const checkReruns = useCheckReruns(pr, source, () => reload(STAGES_A_WRITE_CHANGES['pr.rerunFailedJobs']));
  /** A section's retry: its stages again. */
  const retry = (stages: PrStage[]) => void reload(stages).catch(() => {});
  const [batch, setBatch] = useState<ReviewThreadDraft[]>([]);
  const [review, setReview] = useState<{ open: boolean; event: ReviewEvent; body: string }>({ open: false, event: 'COMMENT', body: '' });
  // Once the header's actions scroll out of sight, they appear again under the assignees (PrActions, twice).
  const [headerActionsInView, setHeaderActionsInView] = useState(true);
  useEffect(() => {
    const button = document.querySelector('.pr-header .pr-review-anchor');
    if (!button) return;
    const observer = new IntersectionObserver(([entry]) => setHeaderActionsInView(entry?.isIntersecting ?? true), { root: document });
    observer.observe(button);
    return () => observer.disconnect();
  }, []);
  // More actions' menu, open beside whichever of the two shows, as the review popover is.
  const [menuOpen, setMenuOpen] = useState(false);
  // An approval r y sent whose answer and reload are still to come (quickApprove).
  const approving = useRef(false);
  // The method the stack's merge dialog opened with; null while it is closed.
  const [mergingStack, setMergingStack] = useState<MergeMethod | null>(null);
  // Whether the sidebar's merge controls ask to confirm merging this PR alone, as their Merge or the top bar's asks.
  const [mergeConfirming, setMergeConfirming] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [reviewerPickerOpen, setReviewerPickerOpen] = useState(false);
  const [stackCollapsed, setStackCollapsed] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [editingDescription, setEditingDescription] = useState(false);
  const editDescriptionButton = useRef<HTMLButtonElement | null>(null);
  // What the reader had selected in the description as its menu opened, which its Quote reply quotes in place of the Markdown.
  const descriptionSelection = useRef<string | null>(null);
  // The new-comment box at the foot of the activity, where the description's Quote reply goes, as a comment's does.
  const composer = useRef<CommentBox | null>(null);
  // The last change of "Merge when ready", which may still be asking GitHub to turn it on while GitHub finishes another
  // stack operation (setMergeWhenReady): the reader's next change, or leaving the page, stops it asking. `stopped` once it
  // stopped asking before GitHub took its "on".
  const autoMergeChange = useRef<{ stop: AbortController; stopped: boolean; done?: Promise<boolean> } | null>(null);
  useEffect(() => () => autoMergeChange.current?.stop.abort(), []);
  // Aborted as the reader leaves the page, which stops a merge GitHub was not ready for asking it again (merge).
  const leavingPage = useRef<AbortController | null>(null);
  useEffect(() => {
    const leaving = new AbortController();
    leavingPage.current = leaving;
    return () => leaving.abort();
  }, []);
  const [legendHidden, setLegendHidden] = useState(() => {
    try {
      return localStorage.getItem('gg:pr-legend-hidden') === '1';
    } catch {
      return false;
    }
  });
  const mergeMethod: MergeMethod = pr.allowedMergeMethods.includes(settings.mergeMethod) ? settings.mergeMethod : pr.defaultMergeMethod;
  // The sidebar's next step, as its action card finds it, which the top bar's merge control follows: while it is to merge
  // the stack and the viewer may, "Merge N PRs" and m open the dialog that does.
  const nextAction = nextActionFor(pr, (['mergeBox', 'stack', 'threads', 'checks'] as const).filter((stage) => data[stage].value === null || data[stage].status === 'placeholder'));
  const stackMerge = nextAction.kind === 'ready-as-stack' && pr.viewerCanMerge ? nextAction.prs : null;
  // The confirm lasts only while this PR can merge alone.
  useEffect(() => {
    if (nextAction.kind !== 'ready') setMergeConfirming(false);
  }, [nextAction.kind]);
  // The merges CarbonLayer runs in the background in this repository, under way or stopped; the sidebar shows the one that
  // merges this PR where the merge controls are.
  const backgroundMerges = useBackgroundMerges(source, pr, reload);
  const backgroundMerge = backgroundMerges.find((merge) => merge.prs.some(({ number }) => number === pr.number)) ?? null;
  // CarbonLayer's own "Merge when ready" for this PR, armed where GitHub would not turn its auto-merge on.
  const mergingWhenReady = backgroundMerge?.whenReady && isUnderWay(backgroundMerge) ? backgroundMerge : null;
  // Each PR's own, this one's and the others' in the repository: they mark the rows of the open PRs they will merge, as
  // GitHub's merge box marks those its stack auto-merge covers.
  const stack = useMemo(() => {
    const armed = backgroundMerges.filter((merge) => merge.whenReady && isUnderWay(merge));
    if (armed.length === 0) return pr.stack;
    return {
      ...pr.stack,
      entries: pr.stack.entries.map((entry) =>
        entry.state === 'OPEN' && armed.some((merge) => merge.prs.some(({ number }) => number === entry.number)) ? { ...entry, willMergeWhenReady: true } : entry,
      ),
    };
  }, [pr.stack, backgroundMerges]);
  // "Merge when ready" turned on above open PRs asks whether they merge when ready too (MergeWhenReadyDialog); `answer`
  // settles with the choice, null for none.
  const [askingWhatMerges, setAskingWhatMerges] = useState<{
    prs: Array<{ number: number; title: string; mergingWhenReady: boolean }>;
    answer: (withBelow: boolean | null) => void;
  } | null>(null);
  useLinkedComment(comment, pr, data, files.revealThread);
  const linkedFile = useLinkedFile(file, lines, pr.files);

  useEffect(() => {
    const filesSection = document.getElementById('pr-files');
    // A link to a comment opens the page at that comment instead.
    if (section !== 'files' || comment || !filesSection) return;
    const events = ['wheel', 'keydown', 'pointerdown'] as const;
    // A link to lines of a file opens the page at them, marked, should the file's diff show them, as it does at a thread's
    // line; the reader scrolling, typing or clicking takes over. Lines it does not show open the page at the file.
    let readerMoved = false;
    const moved = () => (readerMoved = true);
    const unmark = linkedFile && lines ? files.revealLines(linkedFile, lines, () => readerMoved) : null;
    if (unmark) {
      for (const type of events) window.addEventListener(type, moved, { passive: true });
      return () => {
        unmark();
        for (const type of events) window.removeEventListener(type, moved);
      };
    }
    // A link to a file opens the page at the file, once the file list has it.
    const target = (linkedFile && document.getElementById(`gg-file:${linkedFile}`)) || filesSection;
    // The page may be too short to bring the files to the top until the diffs have rendered, so keep them
    // pinned there while the page grows, until the reader takes over or it has settled.
    const pin = () => target.scrollIntoView({ block: 'start' });
    const observer = new ResizeObserver(pin);
    const stop = () => observer.disconnect();
    pin();
    observer.observe(document.body);
    const timer = setTimeout(stop, 3000);
    for (const type of events) window.addEventListener(type, stop, { once: true, passive: true });
    return () => {
      stop();
      clearTimeout(timer);
      for (const type of events) window.removeEventListener(type, stop);
    };
    // The file review is left out: the lines are revealed once, as the link's file is found, with the files as they are then.
  }, [section, comment, linkedFile, lines]);

  useEffect(() => {
    try {
      localStorage.setItem('gg:pr-legend-hidden', legendHidden ? '1' : '0');
    } catch {
      // Storage can be unavailable (blocked site data); the legend then simply shows again next time.
    }
  }, [legendHidden]);

  /**
   * Runs a change against GitHub, then reloads the stages it changed (STAGES_A_WRITE_CHANGES). A failure is reported and
   * its optimistic edit undone.
   */
  async function mutate(
    changed: readonly PrStage[],
    work: () => Promise<void>,
    failure: string,
    { success, undo }: { success?: string; undo?: () => void } = {},
  ): Promise<boolean> {
    try {
      await work();
    } catch (reason) {
      undo?.();
      showToast(`${failure}: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
      return false;
    }
    if (success) showToast(success);
    try {
      await reload(changed);
    } catch (reason) {
      showToast(`Saved, but reloading the PR failed: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
    }
    return true;
  }

  function toggleViewed(path: string) {
    const viewed = pr.files.find((file) => file.path === path)?.viewerViewedState !== 'VIEWED';
    const apply = (value: boolean) => {
      setEdits((current) => ({ ...current, viewed: { ...current.viewed, [path]: value } }));
      files.setCollapsed(path, value);
    };
    apply(viewed);
    // The next file, which now shows right below the viewed one's header, is the one v marks next.
    if (viewed) files.moveOnFrom(path);
    // The file shows its new state already; reloading every file and diff for it would only be slow.
    void mutate([], () => source.markFileViewed(pr.id, path, viewed), 'Could not update the viewed state', { undo: () => apply(!viewed) });
  }

  function setDraft(draft: boolean) {
    setEdits((current) => ({ ...current, isDraft: draft }));
    return mutate(STAGES_A_WRITE_CHANGES['pr.setDraft'], () => source.setDraft(pr.id, draft), draft ? 'Could not convert to draft' : 'Could not mark ready for review', {
      success: draft ? 'Converted to draft' : 'Marked ready for review',
      undo: () => setEdits((current) => ({ ...current, isDraft: null })),
    });
  }

  function closePullRequest() {
    return mutate(
      STAGES_A_WRITE_CHANGES['pr.close'],
      async () => {
        const { branch } = await source.close(pr.id);
        // Closed: what became of its branch says the rest.
        if (branch.kind === 'deleted') showToast(`Closed #${pr.number} and deleted ${pr.headRefName}`);
        else if (branch.kind === 'based-on') {
          const based = branch.numbers.map((number) => `#${number}`).join(', ');
          showToast(`Closed #${pr.number}; kept ${pr.headRefName}, which ${based} ${branch.numbers.length === 1 ? 'is' : 'are'} based on`);
        } else if (branch.kind === 'failed') showToast(`Closed #${pr.number}, but could not delete ${pr.headRefName}: ${branch.reason}`, 'danger');
        else showToast(`Closed #${pr.number}`);
      },
      'Could not close the pull request',
    );
  }

  function reopenPullRequest() {
    return mutate(STAGES_A_WRITE_CHANGES['pr.reopen'], () => source.reopen(pr.id), 'Could not reopen the pull request', { success: `Reopened #${pr.number}` });
  }

  /**
   * Merges this PR alone. While GitHub refuses as not ready yet (askUntilGitHubIsReady), the merge is sent again for 2
   * minutes, saying so once, the button busy meanwhile; each send checks first that the head is still the one the reader
   * saw, so commits pushed meanwhile are never merged. Leaving the page stops it, with nothing merged to report.
   */
  function merge(method: MergeMethod) {
    const leaving = leavingPage.current?.signal;
    return mutate(
      STAGES_A_WRITE_CHANGES['pr.merge'],
      async () => {
        try {
          await askUntilGitHubIsReady(() => source.merge(pr.id, method, pr.headOid), {
            giveUpAfter: 2 * 60_000,
            signal: leaving,
            onNotReady: () => showToast("GitHub isn't ready to merge yet. CarbonLayer will try again for up to 2 minutes."),
          });
        } catch (reason) {
          // Stopped by leaving the page while GitHub was not ready: nothing merged, and nothing to say on another page.
          if (!leaving?.aborted || reason !== leaving.reason) throw reason;
          return;
        }
        showToast(`Merged #${pr.number}`);
      },
      'Could not merge',
    );
  }

  /**
   * Starts merging the stack up to this PR in the background, once it can (src/lib/stack-merges.ts): the page shows how
   * it goes, and says when it has merged.
   */
  async function mergeStack(method: MergeMethod, commit: MergeCommit | undefined, options: Pick<StackMergeRequest, 'ignoreOptionalChecks' | 'rebaseFirst'>): Promise<boolean> {
    const merging = stackToMerge(pr.stack);
    if (!merging) return false;
    try {
      await source.startStackMerge({
        repo: pr.repo,
        number: pr.number,
        prs: merging.map(({ number, title }) => ({ number, title })),
        trunk: pr.stack.trunk,
        method,
        ...(commit && { commit }),
        expectedHeadOid: pr.headOid,
        ...options,
        whenReady: false,
      });
    } catch (reason) {
      showToast(`Could not start the merge: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
      return false;
    }
    showToast(`Merging ${merging.length} PRs. CarbonLayer carries on if this tab closes.`);
    return true;
  }

  /**
   * "Merge when ready" turned on or off, or its method changed, for this PR, as on Graphite each PR's is its own. Turned on
   * from off where open PRs sit below it on its line, the viewer first says whether they merge when ready too
   * (MergeWhenReadyDialog); Cancel leaves it off. With them, in a GitHub-native stack, GitHub's stack auto-merge from this
   * PR, which covers it and them; in a stack GitHub does not know, each of them not merging when ready already, then this
   * one, merges when ready alone. Without them, this PR alone: in a native stack, CarbonLayer's own, once those below have
   * merged, as GitHub's stack auto-merge would merge them with it. Alone, a PR asks GitHub's auto-merge first, as GitHub's
   * merge box sets it, and where GitHub will not turn it on, whatever it answers, CarbonLayer merges it when it is ready
   * instead (mergeWhenReady), so the switch stays on; one off the trunk of a stack GitHub does not know has CarbonLayer's at
   * once, which waits until GitHub has moved it onto the trunk. Turned off, it goes off for this PR alone: CarbonLayer's
   * own for it is cancelled, with nothing on GitHub to undo, and one an earlier build armed for several PRs carries on for
   * the others (mergesLeftWithout); GitHub's is turned off from it, and where GitHub's stack auto-merge covered the open PR
   * right below it, turned on again from that one (GitHub's confirm says that replaces the stack's selections), while the
   * open PRs above it that it covered, which GitHub's cannot cover without this one, merge when ready alone. Another
   * method merges the same PRs with it. While GitHub refuses to turn it on as not ready yet (askUntilGitHubIsReady), as
   * while it finishes another stack operation, CarbonLayer asks it again with the switch on, in a stack or out of one,
   * saying so once, and the switch can be changed meanwhile: that, or leaving the page, stops it asking.
   */
  async function setMergeWhenReady(enabled: boolean, method: MergeMethod): Promise<boolean> {
    const before = autoMergeChange.current;
    before?.stop.abort();
    if (mergingWhenReady) {
      const { repo, number, prs, trunk, expectedHeadOid, ignoreOptionalChecks, rebaseFirst, oneAtATime } = mergingWhenReady;
      try {
        if (enabled) await source.startStackMerge({ repo, number, prs, trunk, method, expectedHeadOid, ignoreOptionalChecks, rebaseFirst, whenReady: true, ...(oneAtATime && { oneAtATime }) });
        else if (prs.length === 1) await source.dropStackMerge(mergingWhenReady.id);
        // Each replaces the merge it was part of (startStackMerge in entrypoints/background.ts), not the one before it.
        else for (const request of mergesLeftWithout(mergingWhenReady, pr.number)) await source.startStackMerge(request);
        return true;
      } catch (reason) {
        showToast(`Could not change Merge when ready: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
        return false;
      }
    }
    // The PRs of the repository merging when ready already: those GitHub's stack auto-merge covers, as this PR's merge box
    // marks them, which marks this one too where it was turned on from a PR above it, and CarbonLayer's own.
    const autoMergeRange = data.mergeBox.value?.autoMergeRange ?? [];
    const alreadyMerging = new Set([...autoMergeRange, ...backgroundMerges.filter((merge) => merge.whenReady && isUnderWay(merge)).flatMap((merge) => merge.prs.map(({ number }) => number))]);
    let withBelow = true;
    if (enabled && pr.autoMerge === null && !autoMergeRange.includes(pr.number)) {
      let below: StackEntry[];
      try {
        const { stack: loaded } = await queryClient.ensureQueryData(prStageQuery(source, pr.repo, pr.number, 'stack'));
        below = loaded.entries.slice(0, loaded.currentIndex).filter((entry) => entry.state === 'OPEN');
      } catch (reason) {
        showToast(`Could not change Merge when ready: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
        return false;
      }
      if (below.length > 0) {
        const { promise, resolve } = Promise.withResolvers<boolean | null>();
        setAskingWhatMerges({ prs: below.map(({ number, title }) => ({ number, title, mergingWhenReady: alreadyMerging.has(number) })), answer: resolve });
        const answer = await promise;
        setAskingWhatMerges(null);
        if (answer === null) return false;
        withBelow = answer;
      }
    }
    // Another method for an auto-merge already on: turned off, then on again with it.
    const switching = enabled && pr.autoMerge !== null && pr.autoMerge.method !== method;
    setEdits((current) => ({ ...current, autoMerge: enabled ? method : false }));
    const change: { stop: AbortController; stopped: boolean; done?: Promise<boolean> } = { stop: new AbortController(), stopped: false };
    // Settled once GitHub has said it is not ready yet, so the switch can be changed again while CarbonLayer asks again.
    const busy = Promise.withResolvers<boolean>();
    const notReady = (refusal: string) => {
      showToast(
        NOT_READY_YET.stackBusy.test(refusal)
          ? 'GitHub is finishing another stack operation. Merge when ready turns on as soon as it can.'
          : "GitHub isn't ready to turn on Merge when ready yet. CarbonLayer will keep trying for a few minutes.",
      );
      busy.resolve(true);
    };
    const done = mutate(
      STAGES_A_WRITE_CHANGES['pr.setAutoMerge'],
      async () => {
        // The change this one stopped may have a request on its way still, which GitHub may take: this one goes once
        // that has its answer, so it turns off or replaces what GitHub took rather than leave it on behind the reader.
        await before?.done;
        // Turned off while CarbonLayer was still asking GitHub to turn it on, which GitHub never took: there is nothing on
        // GitHub to turn off, and GitHub's own page never sends that.
        if (!enabled && before?.stopped) return;
        if (switching) await source.setAutoMerge(pr.id, false, method);
        try {
          if (!enabled) {
            await source.setAutoMerge(pr.id, false, method);
            // What GitHub's disable_auto_merge from this PR does to the rest of its stack auto-merge is UNVERIFIED
            // (docs/research/github-web-mutations.md), so what stays on is set again from what the merge box marked.
            if (autoMergeRange.length === 0) return;
            const { stack } = await queryClient.ensureQueryData(prStageQuery(source, pr.repo, pr.number, 'stack'));
            const below = stack.entries[stack.currentIndex - 1];
            if (below?.state === 'OPEN' && autoMergeRange.includes(below.number)) {
              // The content script writes only to a PR whose page it has loaded: the header of the PR below, asked again.
              const { id, headOid } = await queryClient.fetchQuery({ ...prStageQuery(source, pr.repo, below.number, 'header'), staleTime: 0 });
              await mergeWhenReady(
                id,
                {
                  repo: pr.repo,
                  number: below.number,
                  prs: stack.entries.slice(0, stack.currentIndex).flatMap(({ number, title, state }) => (state === 'OPEN' ? [{ number, title }] : [])),
                  trunk: stack.trunk,
                  method,
                  expectedHeadOid: headOid,
                },
                source,
                { signal: change.stop.signal, onBusy: notReady },
              );
            }
            for (const above of stack.entries.slice(stack.currentIndex + 1).filter((entry) => entry.state === 'OPEN' && autoMergeRange.includes(entry.number))) {
              const prs = [{ number: above.number, title: above.title }];
              await mergeWhenReady(above.id, { repo: pr.repo, number: above.number, prs, trunk: stack.trunk, method, oneAtATime: true }, source, { signal: change.stop.signal });
            }
            return;
          }
          // Read from the stack itself, waiting for it where the page has not loaded it yet: until then the page takes the
          // PR for one alone, and a stack GitHub does not know would be merged into the branch below (core#11576).
          const { stack } = await queryClient.ensureQueryData(prStageQuery(source, pr.repo, pr.number, 'stack'));
          const below = stack.entries.slice(0, stack.currentIndex).filter((entry) => entry.state === 'OPEN');
          if (stack.source === 'native') {
            // With the PRs below, GitHub's stack auto-merge from this PR, which covers them; without them, CarbonLayer's own
            // for this PR alone, once they have merged and this one is the lowest (mergeWhenReady).
            const alone = !withBelow && below.length > 0;
            const by = await mergeWhenReady(
              pr.id,
              {
                repo: pr.repo,
                number: pr.number,
                prs: (alone ? [pr] : [...below, pr]).map(({ number, title }) => ({ number, title })),
                trunk: stack.trunk,
                method,
                expectedHeadOid: pr.headOid,
                ...(alone && { oneAtATime: true }),
              },
              source,
              { signal: change.stop.signal, onBusy: notReady },
            );
            // CarbonLayer's own shows from the merge the background keeps, not as GitHub's auto-merge.
            if (by === 'carbonlayer') setEdits((current) => ({ ...current, autoMerge: null }));
            return;
          }
          // Elsewhere each PR merges when ready alone, the PRs below this one first where they merge too, but for those
          // merging when ready already: one on the trunk as a PR alone, into its own base, as its Merge does; one off the
          // trunk of a stack GitHub does not know by CarbonLayer, once GitHub has moved it onto the trunk (mergeWhenReady).
          for (const entry of withBelow ? below.filter(({ number }) => !alreadyMerging.has(number)) : []) {
            const prs = [{ number: entry.number, title: entry.title }];
            // Off the trunk as the stack lists it, it asks GitHub nothing. Else where its page says, the stack listing some
            // PRs without their base (''), and by its page's id, as the content script writes only to a PR whose page it
            // has loaded: its header, asked again.
            if (entry.baseRefName !== '' && entry.baseRefName !== stack.trunk) {
              await mergeWhenReady(entry.id, { repo: pr.repo, number: entry.number, prs, trunk: stack.trunk, method, oneAtATime: true }, source, { signal: change.stop.signal });
              continue;
            }
            const { id, headOid, baseRefName } = await queryClient.fetchQuery({ ...prStageQuery(source, pr.repo, entry.number, 'header'), staleTime: 0 });
            await mergeWhenReady(
              id,
              { repo: pr.repo, number: entry.number, prs, trunk: stack.trunk, method, expectedHeadOid: headOid, ...(baseRefName !== stack.trunk && { oneAtATime: true }) },
              source,
              { signal: change.stop.signal, onBusy: notReady },
            );
          }
          const oneAtATime = (stack.source === 'graphite-comment' || stack.source === 'branches') && pr.baseRefName !== stack.trunk;
          const by = await mergeWhenReady(
            pr.id,
            {
              repo: pr.repo,
              number: pr.number,
              prs: [{ number: pr.number, title: pr.title }],
              trunk: oneAtATime ? stack.trunk : pr.baseRefName,
              method,
              expectedHeadOid: pr.headOid,
              ...(oneAtATime && { oneAtATime }),
            },
            source,
            { signal: change.stop.signal, onBusy: notReady },
          );
          if (by === 'carbonlayer') setEdits((current) => ({ ...current, autoMerge: null }));
        } catch (reason) {
          // Stopped by the reader's next change, or by leaving the page: neither a failure nor anything to undo.
          if (!change.stop.signal.aborted) throw reason;
          change.stopped = true;
        }
      },
      'Could not change Merge when ready',
      { undo: () => setEdits((current) => ({ ...current, autoMerge: null })) },
    );
    change.done = done;
    autoMergeChange.current = change;
    return Promise.race([done, busy.promise]);
  }

  function react(subjectId: string, content: ReactionContent, add: boolean) {
    const mark = (given: boolean) =>
      setEdits((current) => ({ ...current, reactions: { ...current.reactions, [subjectId]: { ...current.reactions[subjectId], [content]: given } } }));
    mark(add);
    void mutate(STAGES_A_WRITE_CHANGES['pr.react'], () => source.react(pr.id, subjectId, content, add), add ? 'Could not react' : 'Could not take back the reaction', {
      undo: () => mark(!add),
    });
  }

  function openReview(event: ReviewEvent) {
    setReview((current) => ({ ...current, open: true, event: pr.viewerDidAuthor ? 'COMMENT' : event }));
  }

  /**
   * Approves the PR at once with no comment, as Graphite's r y does. GitHub refuses an author's approval of their own PR,
   * so there the page says so and sends nothing; a second r y before GitHub has answered the first and the page has loaded
   * what it changed sends nothing more.
   */
  async function quickApprove() {
    if (pr.viewerDidAuthor) {
      showToast('You cannot approve your own pull request');
      return;
    }
    if (approving.current) return;
    approving.current = true;
    await mutate(STAGES_A_WRITE_CHANGES['pr.review'], () => source.review(pr.id, 'APPROVE', ''), 'Could not approve', { success: `Approved #${pr.number}` });
    approving.current = false;
  }

  const closeReview = useCallback(() => setReview((current) => ({ ...current, open: false })), []);

  const noteActions: NoteActions = {
    reply: (threadId, body) => mutate(STAGES_A_WRITE_CHANGES['pr.replyThread'], () => source.replyThread(threadId, body), 'Could not reply'),
    resolve: (threadId, resolved) => {
      setEdits((current) => ({ ...current, resolved: { ...current.resolved, [threadId]: resolved } }));
      return mutate(STAGES_A_WRITE_CHANGES['pr.resolveThread'], () => source.resolveThread(threadId, resolved), resolved ? 'Could not resolve the thread' : 'Could not unresolve the thread', {
        undo: () => setEdits((current) => ({ ...current, resolved: { ...current.resolved, [threadId]: !resolved } })),
      });
    },
    addToReview: (draft) => setBatch((current) => [...current, draft]),
    commentNow: (draft) =>
      mutate(STAGES_A_WRITE_CHANGES['pr.addThread'], () => source.addThread(pr.id, draft), 'Could not post the comment', {
        success: 'Comment posted',
      }),
    removePending: (index) => setBatch((current) => current.filter((_, at) => at !== index)),
    closeComposer: files.closeComposer,
    editComment: (commentId, version, body) =>
      mutate(STAGES_A_WRITE_CHANGES['pr.editThreadComment'], () => source.editThreadComment(pr.id, commentId, version, body), 'Could not update the comment', {
        success: 'Comment updated',
      }),
    deleteComment: (commentId) =>
      mutate(STAGES_A_WRITE_CHANGES['pr.deleteThreadComment'], () => source.deleteThreadComment(pr.id, commentId), 'Could not delete the comment', {
        success: 'Comment deleted',
      }),
    hideComment: (commentId, reason) =>
      mutate(STAGES_A_WRITE_CHANGES['pr.hideThreadComment'], () => source.hideThreadComment(pr.id, commentId, reason), 'Could not hide the comment', {
        success: 'Comment hidden',
      }),
    unhideComment: (commentId) =>
      mutate(STAGES_A_WRITE_CHANGES['pr.unhideThreadComment'], () => source.unhideThreadComment(pr.id, commentId), 'Could not unhide the comment', {
        success: 'Comment unhidden',
      }),
  };

  usePrKeybindings((action) => {
    const { entries, currentIndex } = pr.stack;
    const currentFile = pr.files.find((file) => file.path === files.currentPath);
    switch (action) {
      case 'next-file':
        return files.stepFile(1);
      case 'prev-file':
        return files.stepFile(-1);
      case 'next-thread':
        return files.stepThread(1);
      case 'prev-thread':
        return files.stepThread(-1);
      case 'toggle-tree':
        return files.toggleTree();
      case 'toggle-stack':
        return setStackCollapsed((collapsed) => !collapsed);
      case 'toggle-comments':
        return setCommentsOpen((open) => !open);
      case 'stack-down': {
        const below = entries[currentIndex - 1];
        return below && goToPr(below);
      }
      case 'stack-up': {
        const above = entries[currentIndex + 1];
        return above && goToPr(above);
      }
      case 'review-comment':
        return openReview('COMMENT');
      case 'review-request-changes':
        return openReview('REQUEST_CHANGES');
      case 'review-approve':
        return openReview('APPROVE');
      case 'quick-approve':
        return void quickApprove();
      case 'edit-reviewers':
        return setReviewerPickerOpen(true);
      case 'rerun-failed-checks':
        return void checkReruns.rerun('failed');
      case 'merge':
        return stackMerge && setMergingStack((open) => open ?? mergeMethod);
      case 'toggle-viewed':
        return currentFile && toggleViewed(currentFile.path);
      case 'toggle-file':
        return currentFile && files.setCollapsed(currentFile.path, !files.isCollapsed(currentFile));
      case 'open-github':
        return openOnGitHub(pr.url);
      case 'go-description':
        return document.getElementById('pr-description')?.scrollIntoView({ block: 'start' });
      case 'go-files':
        return document.getElementById('pr-files')?.scrollIntoView({ block: 'start' });
      case 'copy-number':
      case 'copy-title-link':
      case 'copy-url':
        return void copyPullRequest(pr, action);
      case 'help':
        return setHelpOpen((open) => !open);
      case 'close':
        if (mergingStack) return setMergingStack(null);
        if (helpOpen) return setHelpOpen(false);
        if (review.open) return closeReview();
        return files.closeComposer();
    }
  });

  const reviewPopover = (
      review.open && (
        <ReviewComposer
          pr={pr}
          batch={batch}
          event={review.event}
          body={review.body}
          onEventChange={(event) => setReview((current) => ({ ...current, event }))}
          onBodyChange={(body) => setReview((current) => ({ ...current, body }))}
          onRemove={noteActions.removePending}
          onClose={closeReview}
          onSubmit={async () => {
            const verdict = { COMMENT: 'Review submitted', REQUEST_CHANGES: 'Changes requested', APPROVE: 'Approved' }[review.event];
            const ok = await mutate(STAGES_A_WRITE_CHANGES['pr.review'], () => source.review(pr.id, review.event, review.body, batch), 'Could not submit the review', {
              success: verdict,
            });
            if (ok) {
              setBatch([]);
              setReview({ open: false, event: 'COMMENT', body: '' });
            }
            return ok;
          }}
        />
      )
  );
  const actions = {
    pr,
    batchCount: batch.length,
    commentsOpen,
    onToggleComments: () => setCommentsOpen((open) => !open),
    onFinishReview: () => (review.open ? closeReview() : openReview(review.event)),
    nextAction,
    onMergeStack: () => setMergingStack(mergeMethod),
    // No confirm to open while CarbonLayer's own merge of the stack stands where the merge controls would (BackgroundMergeCard).
    onMergeConfirm: backgroundMerge && !backgroundMerge.whenReady ? null : () => setMergeConfirming(true),
    onMenuOpenChange: setMenuOpen,
    onSetDraft: setDraft,
    onClosePullRequest: closePullRequest,
    onReopenPullRequest: reopenPullRequest,
    onCopied: () => showToast('Link copied'),
  };

  const { descriptionUrl, descriptionMarkdown } = pr;
  // GitHub's menu on the description, in its order: its link and Markdown and quoting it, then Edit where the viewer may; no
  // Reference in new issue, Hide, Delete or Report content, as GitHub's has none.
  const descriptionMenu: MenuItem[][] = [
    [
      ...(descriptionUrl ? [{ label: 'Copy link', icon: 'link', onSelect: () => copyForViewer(descriptionUrl, 'link to description') } satisfies MenuItem] : []),
      ...(descriptionMarkdown !== undefined
        ? [
            { label: 'Copy Markdown', icon: 'markdown', onSelect: () => copyForViewer(descriptionMarkdown, 'description as Markdown') } satisfies MenuItem,
            { label: 'Quote reply', icon: 'quote', onSelect: () => composer.current?.insertQuote(quoteReply(descriptionSelection.current ?? descriptionMarkdown)) } satisfies MenuItem,
          ]
        : []),
    ],
    pr.editableDescription !== undefined && data.header.status !== 'placeholder' ? [{ label: 'Edit', icon: 'pencil', onSelect: () => setEditingDescription(true) } satisfies MenuItem] : [],
  ].filter((group) => group.length > 0);

  return (
    <PrReactions value={{ changed: edits.reactions, react, viewerLogin: header.viewerLogin }}>
      <div className={`pr-page ${legendHidden ? '' : 'has-legend'} ${commentsOpen ? 'has-comments-drawer' : ''}`}>
        <div className="pr-conversation">
          <PrHeader
            pr={pr}
            actions={
              <PrActions
                {...actions}
                reviewPopover={headerActionsInView ? reviewPopover : null}
                menuOpen={menuOpen && headerActionsInView}
              />
            }
          />
          {/* No stack card, not even its skeleton, when the page shows no stack. */}
          {(header.stackSource !== 'none' || pr.stack.source !== 'none') && (
            <Staged state={data.stack} what="the stack" onRetry={() => retry(['stack'])} skeleton={<StackSkeleton />}>
              {() =>
                pr.stack.source !== 'none' && (
                  <StackCard
                    stack={stack}
                    requiredCheckNames={pr.requiredCheckNames}
                    collapsed={stackCollapsed}
                    onToggle={() => setStackCollapsed((collapsed) => !collapsed)}
                    source={source}
                    mergeMethod={settings.mergeMethod}
                    showMerged={settings.stackShowMerged}
                    showClosed={settings.stackShowClosed}
                    onSettingsChange={(patch) =>
                      source.setSettings(patch).catch((reason: unknown) => showToast(`Could not save: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger'))
                    }
                    mergingAsStack={nextAction.kind === 'ready-as-stack' ? nextAction.prs : null}
                  />
                )
              }
            </Staged>
          )}
          <section className="pr-description" id="pr-description" aria-label="Description">
            {/* Where GitHub lets the viewer edit it, its Markdown in GitHub's edit box, in place of the description. */}
            {pr.editableDescription !== undefined && editingDescription ? (
              <CommentEditor
                edit={{
                  markdown: pr.editableDescription,
                  save: (body) =>
                    mutate(STAGES_A_WRITE_CHANGES['pr.editDescription'], () => source.editDescription(pr.id, body), 'Could not update the description', {
                      success: 'Description updated',
                    }),
                }}
                onClose={() => {
                  setEditingDescription(false);
                  requestAnimationFrame(() => editDescriptionButton.current?.focus());
                }}
              />
            ) : (
              <>
                {pr.editableDescription !== undefined && data.header.status !== 'placeholder' && (
                  <EditButton ref={editDescriptionButton} subject="description" onClick={() => setEditingDescription(true)} />
                )}
                {pr.descriptionUrl && <CopyLink url={pr.descriptionUrl} subject="description" />}
                {descriptionMenu.length > 0 && (
                  <CommentMenu
                    disabled={false}
                    groups={descriptionMenu}
                    onOpen={() => {
                      descriptionSelection.current = quotableSelection(document.querySelector('#pr-description > .markdown-body'));
                    }}
                  />
                )}
                {/* The inbox's row has no description; the page's own header brings it. */}
                {data.header.status === 'placeholder' ? (
                  <Skeleton width="100%" height={110} />
                ) : pr.bodyHtml.trim() ? (
                  <Markdown html={pr.bodyHtml} />
                ) : (
                  <p className="pr-muted pr-description-empty">No description provided.</p>
                )}
                <Reactions subjectId={pr.id} reactions={pr.descriptionReactions} />
              </>
            )}
          </section>
          <Activity
            pr={pr}
            stage={data.activity}
            onRetry={() => retry(['activity'])}
            onRevealThread={files.revealThread}
            onComment={(body) => mutate(STAGES_A_WRITE_CHANGES['pr.comment'], () => source.comment(pr.id, body), 'Could not post the comment', { success: 'Comment posted' })}
            onEditComment={(commentId, version, body) =>
              mutate(STAGES_A_WRITE_CHANGES['pr.editComment'], () => source.editComment(pr.id, commentId, version, body), 'Could not update the comment', { success: 'Comment updated' })
            }
            onDeleteComment={(commentId) =>
              mutate(STAGES_A_WRITE_CHANGES['pr.deleteComment'], () => source.deleteComment(pr.id, commentId), 'Could not delete the comment', { success: 'Comment deleted' })
            }
            onHideComment={(commentId, reason) =>
              mutate(STAGES_A_WRITE_CHANGES['pr.hideComment'], () => source.hideComment(pr.id, commentId, reason), 'Could not hide the comment', { success: 'Comment hidden' })
            }
            onUnhideComment={(commentId) =>
              mutate(STAGES_A_WRITE_CHANGES['pr.unhideComment'], () => source.unhideComment(pr.id, commentId), 'Could not unhide the comment', { success: 'Comment unhidden' })
            }
            composer={composer}
          />
        </div>
        <Sidebar
          pr={pr}
          data={data}
          onRetry={retry}
          actions={
            !headerActionsInView && (
              <div className="side-pr-actions">
                <PrActions {...actions} reviewPopover={reviewPopover} menuOpen={menuOpen} inSidebar />
              </div>
            )
          }
          mergeMethod={mergeMethod}
          onAutoMerge={setMergeWhenReady}
          onRevert={async () => {
            try {
              const { url } = await source.revert(pr.id);
              // GitHub's prefilled page for the revert pull request, where it is created.
              if (url) followLink(url);
              else showToast('GitHub made the revert branch; open its pull request from GitHub');
              return true;
            } catch (reason) {
              showToast(`Could not revert: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
              return false;
            }
          }}
          onReopen={reopenPullRequest}
          onMerge={merge}
          onMergeStack={setMergingStack}
          mergeConfirming={mergeConfirming}
          onMergeConfirmingChange={setMergeConfirming}
          backgroundMerge={backgroundMerge}
          onDropBackgroundMerge={async (id) => {
            try {
              await source.dropStackMerge(id);
              return true;
            } catch (reason) {
              showToast(`Could not stop the merge: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
              return false;
            }
          }}
          onRebaseStack={async () => {
            let complete = false;
            const rebased = await mutate(
              STAGES_A_WRITE_CHANGES['pr.rebaseStack'],
              async () => {
                ({ complete } = await source.rebaseStack(pr.id));
              },
              'Could not rebase the stack',
            );
            // GitHub's own words for the rebase, done or still going (it carries on after the answer is due).
            if (rebased) showToast(complete ? 'Rebasing complete' : 'Rebasing stack…');
            return rebased;
          }}
          onViewThreads={() => setCommentsOpen(true)}
          onEditReviewers={() => setReviewerPickerOpen(true)}
          checkReruns={checkReruns}
          reviewersCard={
            <ReviewersCard
              pr={pr}
              pickerOpen={reviewerPickerOpen}
              onPickerOpenChange={setReviewerPickerOpen}
              searchReviewers={(query) => source.reviewerCandidates(pr.id, query)}
              onModify={(add, remove) =>
                mutate(STAGES_A_WRITE_CHANGES['pr.modifyReviewers'], () => source.modifyReviewers(pr.id, add, remove), 'Could not change the reviewers', { success: 'Reviewers updated' })
              }
              onReRequest={(reviewer) =>
                mutate(STAGES_A_WRITE_CHANGES['pr.reRequestReview'], () => source.reRequestReview(pr.id, reviewer.id), 'Could not re-request the review', {
                  success: `Asked ${reviewer.user.login} to review again`,
                })
              }
            />
          }
          labelsCard={
            <LabelsCard
              pr={pr}
              listLabels={() => source.labelCandidates(pr.id)}
              onModify={(add, remove) =>
                mutate(STAGES_A_WRITE_CHANGES['pr.modifyLabels'], () => source.modifyLabels(pr.id, add, remove), 'Could not change the labels', { success: 'Labels updated' })
              }
            />
          }
          assigneesCard={
            <AssigneesCard
              pr={pr}
              viewerLogin={header.viewerLogin}
              listAssignees={() => source.assigneeCandidates(pr.id)}
              onModify={(add, remove) =>
                mutate(STAGES_A_WRITE_CHANGES['pr.modifyAssignees'], () => source.modifyAssignees(pr.id, add, remove), 'Could not change the assignees', { success: 'Assignees updated' })
              }
            />
          }
        />
        <FilesSection
          source={source}
          pr={pr}
          listed={data.files}
          threads={data.threads}
          onRetry={(stage) => retry([stage])}
          review={files}
          batch={batch}
          diffStyle={settings.diffLayout}
          onDiffStyleChange={(diffLayout) =>
            source.setSettings({ diffLayout }).catch((reason: unknown) => showToast(`Could not save: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger'))
          }
          onToggleViewed={toggleViewed}
          noteActions={noteActions}
        />
        {commentsOpen && (
          <CommentsDrawer
            threads={pr.threads}
            stage={data.threads}
            batch={batch}
            files={files.order}
            viewerLogin={header.viewerLogin}
            currentThreadId={files.currentThreadId}
            actions={noteActions}
            onRevealThread={files.revealThread}
            onGoToFile={files.goToFile}
            onRetry={() => retry(['threads'])}
            onClose={() => setCommentsOpen(false)}
          />
        )}
        {legendHidden ? null : <ShortcutLegend onHide={() => setLegendHidden(true)} onShowAll={() => setHelpOpen(true)} />}
        {helpOpen && <ShortcutHelp legendHidden={legendHidden} onShowLegend={() => setLegendHidden(false)} onClose={() => setHelpOpen(false)} />}
        {mergingStack && stackMerge && (
          <MergeStackDialog
            pr={pr}
            prs={stackMerge}
            method={mergingStack}
            underWay={backgroundMerges.some((merge) => isUnderWay(merge) && merge.prs.some(({ number }) => stackMerge.some((entry) => entry.number === number)))}
            proposeCommit={(method) => source.proposedMergeCommit(pr.id, method)}
            onStart={mergeStack}
            onClose={() => setMergingStack(null)}
          />
        )}
        {askingWhatMerges && <MergeWhenReadyDialog prs={askingWhatMerges.prs} onChoose={askingWhatMerges.answer} onClose={() => askingWhatMerges.answer(null)} />}
        <ToastHost />
      </div>
    </PrReactions>
  );
}

function PrHeader({ pr, actions }: { pr: PrDetail; /** The comments button, the one primary button and More actions (PrActions). */ actions: ReactNode }) {
  return (
    <header className="pr-header">
      <div className="pr-header-top">
        <span className="pr-muted">
          {/* The repository's page on GitHub, in this tab as GitHub's own link to it opens. */}
          <a
            className="pr-header-repo"
            href={`https://github.com/${pr.repo.owner}/${pr.repo.name}`}
            onClick={(event) => {
              // A click with ⌘, Ctrl, Shift or Alt, or another button, is the browser's: a new tab or window, or a download.
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              followLink(event.currentTarget.href);
            }}
          >
            {pr.repo.owner}/{pr.repo.name}
          </a>{' '}
          <span className="pr-header-number">#{pr.number}</span>
        </span>
        <span className="pr-header-spacer" />
        {actions}
      </div>
      <h1 className="pr-title">{pr.title}</h1>
      <div className="pr-meta">
        <StatePill pr={pr} />
        <span className="pr-meta-author">
          <Avatar user={pr.author} size={18} />
          <strong>
            <ProfileLink user={pr.author} />
          </strong>
        </span>
        <span className="pr-branches pr-mono" title={`${pr.headRefName} into ${pr.baseRefName}`}>
          <span>{pr.headRefName}</span>
          <span className="pr-muted">→</span>
          <span>{pr.baseRefName}</span>
        </span>
        <span className="pr-muted">
          {pr.changedFiles} {pr.changedFiles === 1 ? 'file' : 'files'}
        </span>
        <span className="pr-diffstat">
          <span className="pr-fg-success">+{pr.additions}</span> <span className="pr-fg-danger">−{pr.deletions}</span>
        </span>
        <span className="pr-muted">
          Updated <RelativeTime date={pr.updatedAt} ago />
        </span>
      </div>
    </header>
  );
}

/** The page until its header arrives (one round trip); a header that failed says so in its place, with a retry. */
function PrSkeleton({ headerError }: { headerError: ReactNode }) {
  return (
    <div className="pr-page pr-skeleton" aria-busy="true" aria-label="Loading pull request">
      <div className="pr-conversation">
        {headerError ?? (
          <>
            <Skeleton width={160} height={12} />
            <Skeleton width="60%" height={26} />
            <Skeleton width="45%" height={14} />
          </>
        )}
        <Skeleton width="100%" height={110} />
        <Skeleton width="100%" height={220} />
      </div>
      <div className="pr-sidebar">
        <Skeleton width="100%" height={70} />
        <Skeleton width="100%" height={90} />
        <Skeleton width="100%" height={180} />
      </div>
    </div>
  );
}

function PrError({ message }: { message: string }) {
  return (
    <div className="pr-error" role="alert">
      <Icon name="x-circle-fill" size={20} className="pr-fg-danger" />
      <div>
        <strong>Could not load this pull request</strong>
        <p>{message}</p>
      </div>
    </div>
  );
}

/** Changes made on this page that the next fetch will confirm, applied over the fetched PR meanwhile. */
interface PendingEdits {
  viewed: Record<string, boolean>;
  resolved: Record<string, boolean>;
  isDraft: boolean | null;
  autoMerge: MergeMethod | false | null;
  /** Shown by each reactions row (PrReactions) rather than applied over the PR, so the diffs keep their notes. */
  reactions: ChangedReactions;
}

/** The fetched PR with this page's not-yet-confirmed changes applied. */
function optimisticPr(pr: PrDetail, edits: PendingEdits): PrDetail {
  // Untouched lists keep their identity, so diffs whose notes did not change are not re-rendered.
  let unresolvedDelta = 0;
  const threads =
    Object.keys(edits.resolved).length === 0
      ? pr.threads
      : pr.threads.map((thread) => {
          const resolved = edits.resolved[thread.id];
          if (resolved === undefined || resolved === thread.isResolved) return thread;
          unresolvedDelta += resolved ? -1 : 1;
          return { ...thread, isResolved: resolved };
        });
  const files =
    Object.keys(edits.viewed).length === 0
      ? pr.files
      : pr.files.map((file) => {
          const viewed = edits.viewed[file.path];
          return viewed === undefined ? file : { ...file, viewerViewedState: viewed ? ('VIEWED' as const) : ('UNVIEWED' as const) };
        });
  const isDraft = edits.isDraft ?? pr.isDraft;
  return {
    ...pr,
    isDraft,
    mergeStatus: isDraft ? 'DRAFT' : pr.mergeStatus === 'DRAFT' ? 'UNKNOWN' : pr.mergeStatus,
    autoMerge: edits.autoMerge === null ? pr.autoMerge : edits.autoMerge === false ? null : { method: edits.autoMerge },
    threads,
    unresolvedThreadCount: Math.max(0, pr.unresolvedThreadCount + unresolvedDelta),
    files,
  };
}

/**
 * The PR's actions: the comments drawer's button, one primary button, and More actions. On the viewer's own PR, where
 * their review can only comment, that button is the merge control that follows the sidebar's next step, and Finish
 * review is the menu's first item; on another's, and on their own once there is no merge control, it is Finish review,
 * and the merge control the menu's first item. In the header, and again under the assignees while the header's are
 * scrolled out of sight; the review popover and the menu open beside the ones in view.
 */
function PrActions({
  pr,
  batchCount,
  commentsOpen,
  onToggleComments,
  onFinishReview,
  nextAction,
  onMergeStack,
  onMergeConfirm,
  reviewPopover,
  menuOpen,
  onMenuOpenChange,
  onSetDraft,
  onClosePullRequest,
  onReopenPullRequest,
  onCopied,
  inSidebar = false,
}: {
  pr: PrDetail;
  batchCount: number;
  commentsOpen: boolean;
  onToggleComments: () => void;
  onFinishReview: () => void;
  /**
   * The sidebar's next step, which the merge control follows: "Merge N PRs" or Merge once ready, disabled where the viewer
   * may not merge; Ready for review on a draft the viewer may update; nothing once merged or closed; otherwise a disabled
   * "Not ready to merge" whose tooltip names the step.
   */
  nextAction: NextAction;
  /** Opens the dialog that merges the stack. */
  onMergeStack: () => void;
  /**
   * Asks the sidebar's merge controls to confirm merging this PR alone, beside their merge method; null while a merge
   * CarbonLayer runs in the background stands in their place, when Merge has nothing to open.
   */
  onMergeConfirm: (() => void) | null;
  /** The review popover, when it is open and opens here. */
  reviewPopover: ReactNode;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  onSetDraft: (draft: boolean) => Promise<boolean>;
  onClosePullRequest: () => Promise<boolean>;
  onReopenPullRequest: () => Promise<boolean>;
  onCopied: () => void;
  inSidebar?: boolean;
}) {
  const menu = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) onMenuOpenChange(false);
    };
    const onKeyDown = (event: KeyboardEvent) => event.key === 'Escape' && onMenuOpenChange(false);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen, onMenuOpenChange]);

  // The merge control, as the row's button and as the menu's item. A draft's own Ready for review, whatever its next step
  // says (a failed required check still leaves it a draft to mark ready), has the menu's own Ready for review for its item.
  const merge: { button: ReactNode; item: ReactNode } | null =
    nextAction.kind === 'ready-as-stack'
      ? {
          button: (
            <Button
              variant="primary"
              className="pr-merge-button"
              disabled={!pr.viewerCanMerge}
              title={pr.viewerCanMerge ? 'Merge the stack (m)' : 'You do not have permission to merge this pull request'}
              onClick={onMergeStack}
            >
              Merge {nextAction.prs.length} PRs
            </Button>
          ),
          item: (
            <button
              role="menuitem"
              disabled={!pr.viewerCanMerge}
              title={pr.viewerCanMerge ? 'Merge the stack (m)' : 'You do not have permission to merge this pull request'}
              onClick={() => {
                onMenuOpenChange(false);
                onMergeStack();
              }}
            >
              <Icon name="git-merge" size={14} />
              Merge {nextAction.prs.length} PRs
            </button>
          ),
        }
      : nextAction.kind === 'ready' && onMergeConfirm
        ? {
            button: (
              <Button
                variant="primary"
                className="pr-merge-button"
                disabled={!pr.viewerCanMerge}
                title={pr.viewerCanMerge ? undefined : 'You do not have permission to merge this pull request'}
                onClick={onMergeConfirm}
              >
                <Icon name="git-merge" size={14} />
                Merge
              </Button>
            ),
            item: (
              <button
                role="menuitem"
                disabled={!pr.viewerCanMerge}
                title={pr.viewerCanMerge ? undefined : 'You do not have permission to merge this pull request'}
                onClick={() => {
                  onMenuOpenChange(false);
                  onMergeConfirm();
                }}
              >
                <Icon name="git-merge" size={14} />
                Merge
              </button>
            ),
          }
        : pr.isDraft && pr.viewerCanUpdate
          ? {
              button: (
                <Button variant="primary" onClick={() => void onSetDraft(false)}>
                  Ready for review
                </Button>
              ),
              item: null,
            }
          : !pr.isDraft && !['ready-as-stack', 'ready', 'draft', 'merged', 'closed'].includes(nextAction.kind)
            ? {
                button: (
                  <Button icon="alert" disabled title={nextAction.title}>
                    Not ready to merge
                  </Button>
                ),
                item: (
                  <button role="menuitem" disabled title={nextAction.title}>
                    <Icon name="alert" size={14} />
                    Not ready to merge
                  </button>
                ),
              }
            : null;

  return (
    <>
      {/* Opens the comments drawer; counts the open conversations once the threads have arrived. */}
      <Button
        className="pr-comments-toggle"
        icon="comment-discussion"
        onClick={onToggleComments}
        aria-pressed={commentsOpen}
        aria-label={pr.conversations ? `Comments: ${pr.unresolvedThreadCount} open` : 'Comments'}
        title="Comments (C)"
      >
        {pr.conversations ? pr.unresolvedThreadCount : null}
      </Button>
      <PrimaryAction popover={reviewPopover} floating={inSidebar}>
        {merge && pr.viewerDidAuthor ? (
          merge.button
        ) : (
          <Button variant="primary" onClick={onFinishReview} aria-expanded={Boolean(reviewPopover)} title="Finish review (r c)">
            Finish review
            {batchCount > 0 && <span className="pr-badge pr-review-badge">{batchCount}</span>}
          </Button>
        )}
      </PrimaryAction>
      <div className="pr-menu" ref={menu}>
        <Button onClick={() => onMenuOpenChange(!menuOpen)} aria-haspopup="menu" aria-expanded={menuOpen} aria-label="More actions">
          <Icon name="kebab-horizontal" size={14} />
        </Button>
        {menuOpen && (
          <div className="pr-menu-list" role="menu">
            {/* First, whichever of Finish review and the merge control the row's primary button is not. */}
            {merge && pr.viewerDidAuthor ? (
              <button
                role="menuitem"
                onClick={() => {
                  onMenuOpenChange(false);
                  onFinishReview();
                }}
              >
                <Icon name="comment" size={14} />
                Finish review
                {batchCount > 0 && <span className="pr-badge pr-review-badge">{batchCount}</span>}
              </button>
            ) : (
              merge?.item
            )}
            {pr.state === 'OPEN' && pr.viewerCanUpdate && (
              <button
                role="menuitem"
                onClick={() => {
                  onMenuOpenChange(false);
                  void onSetDraft(!pr.isDraft);
                }}
              >
                <Icon name={pr.isDraft ? 'eye' : 'git-pull-request-draft'} size={14} />
                {pr.isDraft ? 'Ready for review' : 'Convert to draft'}
              </button>
            )}
            <button
              role="menuitem"
              onClick={() => {
                onMenuOpenChange(false);
                navigator.clipboard.writeText(pr.url).then(onCopied, () => showToast('Could not copy the link', 'danger'));
              }}
            >
              <Icon name="link-external" size={14} />
              Copy link
            </button>
            {/* The PR on Graphite's own site (app.graphite.com/github/pr/<owner>/<repo>/<number>), in a new tab. */}
            <button
              role="menuitem"
              onClick={() => {
                onMenuOpenChange(false);
                openInNewTab(`https://app.graphite.com/github/pr/${pr.repo.owner}/${pr.repo.name}/${pr.number}`);
              }}
            >
              <Icon name="stack" size={14} />
              Open in Graphite
            </button>
            {/* As GitHub's "Close pull request": closed at once, without merging; last, apart from the rest. */}
            {pr.state === 'OPEN' && pr.viewerCanUpdate && (
              <>
                <div role="separator" className="pr-menu-separator" />
                <button
                  role="menuitem"
                  onClick={() => {
                    onMenuOpenChange(false);
                    void onClosePullRequest();
                  }}
                >
                  <Icon name="git-pull-request-closed" size={14} />
                  Close pull request
                </button>
              </>
            )}
            {/* A closed PR's in its place, as GitHub's "Reopen pull request". */}
            {pr.state === 'CLOSED' && pr.viewerCanUpdate && (
              <>
                <div role="separator" className="pr-menu-separator" />
                <button
                  role="menuitem"
                  onClick={() => {
                    onMenuOpenChange(false);
                    void onReopenPullRequest();
                  }}
                >
                  <Icon name="git-pull-request" size={14} />
                  Reopen pull request
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

/**
 * The row's one primary button, Finish review or the merge control, with the review popover under it wherever the review
 * was opened from (the button, the menu's Finish review, or r c); in the sidebar the popover floats beside it instead,
 * rendered into the body since the sidebar would clip it.
 */
function PrimaryAction({ popover, floating, children }: { popover: ReactNode; floating: boolean; children: ReactNode }) {
  const anchor = useRef<HTMLDivElement | null>(null);
  const [at, setAt] = useState<{ top: number; right: number; above: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!popover || !floating) return;
    // Below the button when the popover fits there, else above it (the button often sits low in the sidebar).
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      const height = anchor.current?.querySelector('.review-popover')?.getBoundingClientRect().height ?? 320;
      if (!rect) return;
      const above = window.innerHeight - rect.bottom < height + 12 && rect.top > window.innerHeight - rect.bottom;
      setAt({ top: above ? rect.top : rect.bottom, right: window.innerWidth - rect.right, above });
    };
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [popover, floating]);
  return (
    <div className="pr-review-anchor" ref={anchor}>
      {children}
      {!floating
        ? popover
        : popover &&
          at &&
          // In the body, past the sidebar's clipping; still a `.pr-review-anchor`, so clicks inside it keep it open.
          createPortal(
            <div className={`pr-review-anchor review-popover-float ${at.above ? 'is-above' : ''}`} style={{ top: at.top, right: at.right }}>
              {popover}
            </div>,
            document.body,
          )}
    </div>
  );
}

/**
 * Opens the page at the comment a GitHub link to the PR names (`route.comment`) and marks it, like GitHub's own page:
 * the description, a comment or review in the activity, or a comment in a diff thread, once the stage that has it has
 * arrived. A link to a comment the page does not show (hidden, or gone) leaves the page as it is.
 */
function useLinkedComment(anchor: string | undefined, pr: PrDetail, data: PrPageData, revealThread: (threadId: string, readerMoved?: () => boolean) => void) {
  // Where the linked comment shows, for the anchor that names it. Each link is looked up once, so a later reload of the
  // stage leaves the reader be; a route that names no comment forgets it, so that naming it again looks it up again.
  const [linked, setLinked] = useState<{ anchor: string; find: () => Element | null | undefined; block: ScrollLogicalPosition } | null>(null);
  const lookedUp = useRef<string | null>(null);
  // As a browser does with a link's anchor, the link gives up once the reader has scrolled, typed or clicked.
  const readerMoved = useRef(false);

  useEffect(() => {
    readerMoved.current = false;
  }, [anchor]);
  useEffect(() => {
    const moved = () => {
      readerMoved.current = true;
      // A comment the reader clicked holds the focus (Comment.tsx) only until they move on, so that Back or Forward to it
      // later still brings it into view; a click elsewhere takes the focus by itself.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.classList.contains('pr-comment')) focused.blur();
    };
    const events = ['wheel', 'keydown', 'pointerdown'] as const;
    for (const type of events) window.addEventListener(type, moved, { passive: true });
    return () => {
      for (const type of events) window.removeEventListener(type, moved);
    };
  }, []);

  useEffect(() => {
    if (!anchor) lookedUp.current = null;
    if (!anchor || lookedUp.current === anchor) return;
    const isLinked = (url: string | null | undefined) => url?.endsWith(`#${anchor}`) ?? false;
    // A comment's timestamp links to its permalink (Comment.tsx), so the permalink finds it on the page.
    const commentIn = (scope: string, url: string) =>
      [...document.querySelectorAll(`${scope} a.pr-comment-time`)].find((link) => link.getAttribute('href') === url)?.closest('.pr-comment');
    if (anchor.startsWith('issue-')) {
      lookedUp.current = anchor;
      if (isLinked(pr.descriptionUrl)) setLinked({ anchor, find: () => document.getElementById('pr-description'), block: 'start' });
    } else if (anchor.startsWith('discussion_r')) {
      if (data.threads.status === 'loading') return;
      lookedUp.current = anchor;
      const thread = pr.threads.find((candidate) => candidate.comments.some((comment) => isLinked(comment.url)));
      const url = thread?.comments.map((comment) => comment.url).find(isLinked);
      // A reader who scrolled, typed or clicked while the threads loaded keeps their place, as with any other link.
      if (!thread || !url || readerMoved.current) return;
      // In the diff's thread, not its copy in the comments drawer.
      const find = () => commentIn(`[data-thread-id="${CSS.escape(thread.id)}"]`, url);
      // Its file expanded and the thread opened, resolved or not; its diff may still be on its way. A comment the reader
      // already sees stays where it is, as does one they clicked, which holds the focus (Comment.tsx); its copy in the
      // drawer holding it does not, so a click there brings the diff to the comment.
      revealThread(thread.id, () => readerMoved.current || readerIsAt(find()));
      setLinked({ anchor, find, block: 'center' });
    } else {
      if (data.activity.status === 'loading') return;
      lookedUp.current = anchor;
      const url = pr.timeline.map((entry) => (entry.kind === 'comment' || entry.kind === 'review' ? entry.url : null)).find(isLinked);
      if (url) setLinked({ anchor, find: () => commentIn('.timeline', url)?.closest('.timeline-card'), block: 'start' });
    }
  }, [anchor, pr, data.threads.status, data.activity.status, revealThread]);

  // As GitHub's `:target`, the mark follows the route: it stays while the route names the comment, and a route that names
  // another, or none, takes it off.
  const shown = linked?.anchor === anchor ? linked : null;
  // Once it has a box, into view unless the reader already sees it whole, and marked; it is looked for ten seconds at most.
  useEffect(() => {
    if (!shown) return;
    let marked: Element | null = null;
    let frame = 0;
    const started = performance.now();
    const land = () => {
      if (readerMoved.current) return;
      const element = shown.find();
      if (element && element.getClientRects().length > 0) {
        if (!readerIsAt(element)) element.scrollIntoView({ block: shown.block });
        element.classList.add('is-linked');
        marked = element;
      } else if (performance.now() - started < 10_000) {
        frame = requestAnimationFrame(land);
      }
    };
    frame = requestAnimationFrame(land);
    return () => {
      cancelAnimationFrame(frame);
      marked?.classList.remove('is-linked');
    };
  }, [shown]);
}

/**
 * The changed file a GitHub link to the PR's files names (`route.file`, `fileAnchor`), once the file list has it (and,
 * for a link to lines of it, `route.lines`, its diff, which decides whether the page can open at them): its path; null
 * before that, for a file the PR does not change, and when the reader scrolled, typed or clicked before it was found.
 */
function useLinkedFile(anchor: string | undefined, lines: Extract<AppRoute, { page: 'pr' }>['lines'], files: ChangedFile[]): string | null {
  const [linked, setLinked] = useState<{ anchor: string; path: string } | null>(null);
  // As a browser does with a link's anchor, the link gives up once the reader has scrolled, typed or clicked.
  const readerMoved = useRef(false);

  useEffect(() => {
    if (!anchor) return;
    readerMoved.current = false;
    const moved = () => (readerMoved.current = true);
    const events = ['wheel', 'keydown', 'pointerdown'] as const;
    for (const type of events) window.addEventListener(type, moved, { passive: true });
    return () => {
      for (const type of events) window.removeEventListener(type, moved);
    };
  }, [anchor, lines]);

  useEffect(() => {
    if (!anchor) return;
    let current = true;
    // The anchor is a hash of the path, so each file's is worked out to find the one it names.
    void Promise.all(files.map(async (file) => ((await fileAnchor(file.path)) === anchor ? file : null))).then((found) => {
      const file = found.find((candidate) => candidate !== null);
      // A file's diff has arrived once it has lines, or GitHub's reason for sending none.
      if (current && file && (!lines || file.patch !== null || file.withheld !== null) && !readerMoved.current) setLinked({ anchor, path: file.path });
    });
    return () => {
      current = false;
    };
  }, [anchor, lines, files]);

  return linked && linked.anchor === anchor ? linked.path : null;
}

/**
 * The stack merges CarbonLayer runs in the background in the PR's repository (src/lib/stack-merges.ts), under way or
 * stopped. Once the one that merges this PR has rebased the stack, the page loads again what that changed; once it has
 * merged it, what the merge changed, and a toast says so; once another PR's own in its stack has merged, what that
 * merge changed here, quietly.
 */
function useBackgroundMerges(source: DataSource, pr: PrDetail, reload: (stages: readonly PrStage[]) => Promise<void>): StackMerge[] {
  const [merges, setMerges] = useState<StackMerge[]>([]);
  const latestReload = useRef(reload);
  latestReload.current = reload;
  const latestStack = useRef(pr.stack);
  latestStack.current = pr.stack;
  const { owner, name } = pr.repo;
  const { number } = pr;
  useEffect(() => {
    // What the page showed before each change, to tell what the change did; undefined before the first.
    let shown: StackMerge | null | undefined;
    // Each merge in the repository by id as the page last saw it, merged or not.
    let seen = new Map<string, boolean>();
    return source.watchStackMerges((all) => {
      const inRepository = all.filter((candidate) => candidate.repo.owner === owner && candidate.repo.name === name);
      const before = shown;
      const next = inRepository.find((candidate) => candidate.prs.some((entry) => entry.number === number)) ?? null;
      shown = next;
      const seenBefore = seen;
      seen = new Map(inRepository.map((candidate) => [candidate.id, candidate.step.kind === 'merged']));
      setMerges(inRepository);
      // Another PR's own merge in this stack has merged: this PR's base, the stack's rows and what this PR's own waits on
      // may have changed with it.
      const mergedInStack = inRepository.some(
        (candidate) =>
          candidate.id !== next?.id &&
          candidate.step.kind === 'merged' &&
          seenBefore.get(candidate.id) === false &&
          candidate.prs.some((merged) => latestStack.current.entries.some((entry) => entry.number === merged.number)),
      );
      if (mergedInStack) latestReload.current(STAGES_A_WRITE_CHANGES['pr.merge']).catch(() => {});
      if (!before || !next || before.id !== next.id || before.step.kind === next.step.kind) return;
      if (next.step.kind === 'merged') {
        // A PR "Merge when ready" merged alone says so as its Merge does.
        showToast(next.prs.length === 1 ? `Merged #${next.number}` : `Merged ${next.prs.length} PRs`);
        latestReload.current(STAGES_A_WRITE_CHANGES['pr.merge']).catch((reason: unknown) =>
          showToast(`Merged, but reloading the PR failed: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger'),
        );
      } else if (before.step.kind === 'rebasing' && next.step.kind !== 'stopped') {
        latestReload.current(STAGES_A_WRITE_CHANGES['pr.rebaseStack']).catch(() => {});
      }
    });
  }, [source, owner, name, number]);
  return merges;
}

/**
 * Whether the reader is at a comment: they see all of it, or clicked it, which focuses the comment itself (Comment.tsx).
 * The focus on a control inside it says nothing: a click on its time focuses the link, and Back and Forward leave it there.
 */
function readerIsAt(element: Element | null | undefined): boolean {
  const focused = document.activeElement;
  return (!!focused?.classList.contains('pr-comment') && !!element?.contains(focused)) || readerSees(element);
}

/**
 * Whether the reader already sees all of an element: inside the viewport, and neither its top nor its bottom under what
 * sticks to the top of the page (the files' toolbar, a diff's file header) or floats over it (the shortcut legend).
 */
function readerSees(element: Element | null | undefined): boolean {
  if (!element) return false;
  const box = element.getBoundingClientRect();
  if (box.height === 0 || box.top < 0 || box.bottom > innerHeight) return false;
  // Just inside its top and bottom edges, clear of a rounded corner.
  const x = box.left + Math.min(box.width / 2, 16);
  return [box.top + 2, box.bottom - 2].every((y) => {
    const onTop = document.elementFromPoint(x, y);
    return onTop !== null && element.contains(onTop);
  });
}
