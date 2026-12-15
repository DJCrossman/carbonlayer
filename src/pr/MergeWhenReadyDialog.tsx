// "Merge when ready" turned on for a PR with open PRs below it on its line, as Graphite asks: whether they merge when
// ready too, or only this PR, once they have merged by other means. Each PR's switch is its own (src/lib/stack-merges.ts).
import { useEffect, useId, useState } from 'react';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import './merge-when-ready.css';

/**
 * The open PRs below this one, nearest first, those already merging when ready marked as the stack card marks them, and
 * "This pull request and the N below" (focused as it opens), "This pull request only" and Cancel. Esc, Cancel or a click
 * outside close it, choosing nothing; the focus goes round inside it while it is open, and back to what had it once it
 * closes.
 */
export function MergeWhenReadyDialog({
  prs,
  onChoose,
  onClose,
}: {
  /** The open PRs below this one on its line, bottom first, and whether each already merges when ready. */
  prs: Array<{ number: number; title: string; mergingWhenReady: boolean }>;
  /** `withBelow`: the PRs below merge when ready too. */
  onChoose: (withBelow: boolean) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const introId = useId();
  // What had the focus as it opened gets it back once the dialog has gone.
  const [opener] = useState(() => document.activeElement);
  useEffect(
    () => () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    },
    [opener],
  );
  return (
    <div className="pr-overlay" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <div
        className="pr-dialog merge-when-ready"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={introId}
        onKeyDown={(event) => {
          // The page's own shortcuts stay out of the dialog.
          event.stopPropagation();
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          } else if (event.key === 'Tab') {
            const buttons = [...event.currentTarget.querySelectorAll('button')];
            const first = buttons[0];
            const last = buttons.at(-1);
            const leaving = event.shiftKey ? document.activeElement === first : document.activeElement === last;
            if (!leaving) return;
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }}
      >
        <div className="pr-dialog-title" id={titleId}>
          <Icon name="git-merge" size={16} />
          Merge when ready
        </div>
        <p className="pr-muted" id={introId}>
          {prs.length === 1 ? 'The open pull request below this one merges first.' : `The ${prs.length} open pull requests below this one merge first.`} Merge{' '}
          {prs.length === 1 ? 'it' : 'them'} when ready too, or only this one once {prs.length === 1 ? 'it has' : 'they have'} merged?
        </p>
        <ul className="merge-when-ready-prs" aria-label="Open pull requests below this one">
          {[...prs].reverse().map((pr) => (
            <li key={pr.number} className="merge-when-ready-pr">
              <span className="pr-muted">#{pr.number}</span>
              <span className="merge-when-ready-pr-title">{pr.title}</span>
              {pr.mergingWhenReady && <span className="merge-when-ready-pr-tag">will merge when ready</span>}
            </li>
          ))}
        </ul>
        <div className="merge-when-ready-actions">
          <Button onClick={onClose}>Cancel</Button>
          <Button onClick={() => onChoose(false)}>This pull request only</Button>
          <Button variant="primary" autoFocus onClick={() => onChoose(true)}>
            This pull request and the {prs.length} below
          </Button>
        </div>
      </div>
    </div>
  );
}
