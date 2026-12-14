// The stack card: every PR in the stack on a vertical rail, tip at the top and trunk at the bottom, each with its
// conversations and Graphite's one pill for where it stands, a fork off the line indented on a rail of its own, merged and
// closed PRs as the header's ⋯ shows them; and the card as it looks while the stack loads.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import type { DataSource } from '../app/data-source';
import { inboxRowFor, useRowEnrichment } from '../inbox/row-details';
import type { Stack, StackEntry } from '../lib/model';
import type { MergeMethod } from '../lib/rpc';
import type { Settings } from '../lib/settings';
import { Avatar } from '../ui/Avatar';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { Icon } from '../ui/Icon';
import { RelativeTime } from '../ui/RelativeTime';
import { Skeleton } from '../ui/Skeleton';
import { StatusPill } from '../ui/StatusPill';
import { showToast } from '../ui/Toast';
import { goToPr } from './navigation';
import { stackRowPillFor, stackRowsFor } from './next-action';
import { useLoadAhead } from './page-data';
import { StackMenu } from './StackMenu';
import { StackRowSkeleton } from './StackRowSkeleton';
import './stack.css';

/**
 * The stack's entries. The viewed PR's statuses come with its page; every other entry's with the same row details the
 * inbox shows for a PR (src/inbox/row-details.ts), asked for while the card is open and kept under the inbox's own key
 * for a PR the inbox showed, so either page finds what the other asked for. An entry the pointer rests on loads its page
 * ahead, as an inbox row does. A fork off the line is drawn as Graphite draws it: indented, right above the entry it
 * branches from, its dot on a short rail that curves out of the main one, its own forks above it; the header counts the
 * line alone, and tags a stack GitHub doesn't track (one Graphite's comment or the branches list) "Graphite stack",
 * with where CarbonLayer found it on hover. Its header's Copy stack puts the line on the clipboard as Markdown, as
 * Graphite's comment lists it: the top of the stack first, an item for each PR linked to it, and trunk last. The forks
 * are left out: a list of one line has no place for them that would not read as part of it. Its ⋯ (`StackMenu`) hides
 * the stack's merged or closed PRs, but the viewed one, from the rows alone (`stackRowsFor`): the header's count and
 * Copy stack still count the whole line. While a stack the branches make has only its first chunk, each fork it left out
 * is a skeleton row where it will go, until the whole stack takes their place.
 */
export function StackCard({
  stack,
  requiredCheckNames,
  collapsed,
  onToggle,
  source,
  mergeMethod,
  showMerged,
  showClosed,
  onSettingsChange,
  mergingAsStack,
}: {
  stack: Stack;
  /** The viewed PR's required checks, which its page names; each other entry's come with its row details. */
  requiredCheckNames: readonly string[];
  collapsed: boolean;
  onToggle: () => void;
  source: DataSource;
  /** The merge method in the settings, which the row details go by. */
  mergeMethod: MergeMethod;
  /** Whether the card draws the stack's merged PRs, as the settings say (`stackShowMerged`). */
  showMerged: boolean;
  /** Whether the card draws the stack's closed PRs, as the settings say (`stackShowClosed`). */
  showClosed: boolean;
  /** Saves the setting the ⋯ menu's Show merged PRs or Show closed PRs changed. */
  onSettingsChange: (patch: Pick<Partial<Settings>, 'stackShowMerged' | 'stackShowClosed'>) => void;
  /**
   * The PRs the page's next step merges with the viewed one as a stack, whose rows say so as Graphite's do; null while that
   * step is another, so the rows never read ready where the sidebar does not.
   */
  mergingAsStack: StackEntry[] | null;
}) {
  const queryClient = useQueryClient();
  // Each other entry and each fork as the inbox last showed it, when it did, else as the stack names it.
  const rows = useMemo(
    () => new Map([...stack.entries, ...stack.forks].flatMap((entry, index) => (index === stack.currentIndex ? [] : [[entry.id, inboxRowFor(queryClient, entry.repo, entry.number) ?? entry] as const]))),
    [queryClient, stack],
  );
  const details = useRowEnrichment(source, [...rows.values()], mergeMethod);
  const loadAhead = useLoadAhead(source);
  useEffect(() => {
    if (!collapsed) for (const row of rows.values()) details.want(row);
  }, [rows, collapsed]);
  // The rows top first, each entry's forks right above it and the forks still to come below those, the merged and closed
  // PRs the ⋯ hides left out.
  const drawn = stackRowsFor(stack, { merged: showMerged, closed: showClosed });
  return (
    <Card className="stack-card">
      {/* A click anywhere on the header folds the card, but on Copy stack and the ⋯ menu (stack.css). */}
      <div className="stack-header">
        <button className="stack-toggle" onClick={onToggle} aria-expanded={!collapsed} title="Toggle stack (s)">
          <Icon name="stack" size={14} className="pr-fg-muted" />
          <span>
            Stack <span className="pr-muted">· {stack.currentIndex + 1} of {stack.entries.length}</span>
          </span>
          {/* A stack GitHub doesn't track, as the inbox's amber chip marks one, and on hover where CarbonLayer found it. */}
          {(stack.source === 'graphite-comment' || stack.source === 'branches') && (
            <span
              className="stack-untracked"
              title={
                stack.source === 'branches'
                  ? "GitHub doesn't track this stack. CarbonLayer found it from the pull requests' branches."
                  : "GitHub doesn't track this stack. CarbonLayer found it from Graphite's stack comment on this pull request."
              }
            >
              Graphite stack
            </span>
          )}
        </button>
        <span className="files-toolbar-spacer" />
        <Button
          variant="ghost"
          size="sm"
          icon="link"
          className="stack-copy"
          onClick={() =>
            navigator.clipboard
              .writeText([...[...stack.entries].reverse().map((pr) => `- [#${pr.number} ${pr.title}](${pr.url})`), `- \`${stack.trunk}\``].join('\n'))
              .then(
                () => showToast('Copied stack'),
                () => showToast('Could not copy the stack', 'danger'),
              )
          }
        >
          Copy stack
        </Button>
        <StackMenu showMerged={showMerged} showClosed={showClosed} onSettingsChange={onSettingsChange} />
        <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={14} className="pr-fg-muted" />
      </div>
      {!collapsed && (
        <ol className="stack-rail">
          {drawn.flatMap(({ pr, index, pendingForks = 0 }) => {
            const row = rows.get(pr.id);
            const found = row && details.found.get(row.id)?.enrichment;
            // What the inbox would show for it: its row's verdict and checks, what its details found over them.
            const shown = row && found ? { ...pr, reviewDecision: row.reviewDecision, ci: row.ci, ...found } : pr;
            return [
              ...Array.from({ length: pendingForks }, (_, nth) => <StackRowSkeleton key={`${pr.id} pending ${nth}`} titleWidth="45%" fork />),
              <StackRow
                key={pr.id}
                pr={shown}
                current={index === stack.currentIndex}
                fork={index === null}
                waiting={row !== undefined && found === undefined}
                readyToMerge={mergingAsStack?.some(({ number }) => number === pr.number) ?? false}
                requiredCheckNames={index === stack.currentIndex ? requiredCheckNames : (found?.requiredCheckNames ?? [])}
                onIntent={() => loadAhead(pr)}
              />,
            ];
          })}
          <li className="stack-row is-trunk">
            <span className="stack-dot" />
            <span className="pr-mono">{stack.trunk}</span>
            <span className="pr-muted">trunk</span>
          </li>
        </ol>
      )}
    </Card>
  );
}

/** The stack card before its entries arrive: its header, and a row each for a few of them. */
export function StackSkeleton() {
  return (
    <Card className="stack-card">
      <div className="stack-header is-loading" aria-busy="true" aria-label="Loading the stack">
        <Icon name="stack" size={14} className="pr-fg-muted" />
        <span>Stack</span>
      </div>
      <ol className="stack-rail">
        {['55%', '45%', '50%'].map((width, index) => (
          <StackRowSkeleton key={index} titleWidth={width} />
        ))}
      </ol>
    </Card>
  );
}

function StackRow({
  pr,
  current,
  fork,
  waiting,
  readyToMerge,
  requiredCheckNames,
  onIntent,
}: {
  pr: StackEntry;
  current: boolean;
  /** A PR off the stack's line: its row is indented, its dot on a short rail of its own. */
  fork: boolean;
  /** Its row details have not arrived and the cache had none: its pill shows a small skeleton. */
  waiting: boolean;
  /** The page's next step merges it in merging the viewed PR as a stack: the viewed PR's row reads "Ready to merge as stack", one below it "Ready to merge". */
  readyToMerge: boolean;
  /** The required checks its page or its row details name; none until GitHub has said. */
  requiredCheckNames: readonly string[];
  /** The pointer rested on another entry: the viewer may open it next. */
  onIntent: () => void;
}) {
  // The pointer resting 150 ms on the entry, not passing over it.
  const resting = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(resting.current), []);
  const pill = stackRowPillFor(pr, requiredCheckNames, readyToMerge ? (current ? 'viewed' : 'below') : null);
  return (
    <li
      className={`stack-row ${current ? 'is-current' : ''} ${fork ? 'is-fork' : ''} ${pr.state === 'MERGED' ? 'is-merged' : ''}`}
      onMouseEnter={() => !current && (resting.current = setTimeout(onIntent, 150))}
      onMouseLeave={() => clearTimeout(resting.current)}
    >
      <span className="stack-dot" />
      {/* Who opened it; an entry whose page header GitHub did not answer keeps the space empty. */}
      <span className="stack-author">{pr.author && <Avatar user={pr.author} size={16} />}</span>
      <span className="stack-number pr-muted">#{pr.number}</span>
      {/* The title, and right after it Graphite's "will merge when ready" (GitHub merges it once every PR auto-merge covers
          meets the merge requirements), so the statuses keep their column on every row. */}
      <span className="stack-title-line">
        {current ? (
          <span className="stack-title">{pr.title}</span>
        ) : (
          <a
            className="stack-title"
            href={pr.url}
            onClick={(event) => {
              // A click with ⌘, Ctrl, Shift or Alt, or another button, is the browser's: a new tab or window, or a download.
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              goToPr(pr);
            }}
          >
            {pr.title}
          </a>
        )}
        {pr.willMergeWhenReady && <span className="stack-merge-when-ready">will merge when ready</span>}
      </span>
      <span className="stack-status">
        {/* Graphite's conversation counter, resolved of all; an entry with none, or whose threads GitHub did not send, shows nothing. */}
        {pr.conversations && pr.conversations.total > 0 && (
          <span
            className="stack-conversations pr-muted"
            title={`${pr.conversations.resolved} of ${pr.conversations.total} ${pr.conversations.total === 1 ? 'conversation' : 'conversations'} resolved`}
          >
            <Icon name="comment-discussion" size={12} />
            {pr.conversations.resolved}/{pr.conversations.total}
          </span>
        )}
        {/* Graphite's one pill, its reason on hover: an open PR's waits for the row's details, unless GitHub merges it with
            the viewed PR as a stack, while a merged or closed one says so at once. No mergeability known shows nothing. */}
        {waiting && pr.state === 'OPEN' && !readyToMerge ? (
          <Skeleton width={72} height={10} />
        ) : (
          pill && (
            <StatusPill tone={pill.tone} icon={pill.icon} title={pill.title}>
              {pill.label}
            </StatusPill>
          )
        )}
        <RelativeTime date={pr.updatedAt} />
      </span>
    </li>
  );
}
