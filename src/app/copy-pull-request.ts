// Linear's copy shortcuts, which the PR page has for its pull request and the inbox for the row under the pointer: ⌘.
// copies the PR's number, ⌘C its title as a link and ⌘, its URL (Ctrl for ⌘ off macOS), and a toast says what was
// copied. Each page's keyboard handling leaves ⌘C to the browser while text is selected or a text field has focus.
// An inbox section's copy menu copies every PR it lists the same ways, and their titles alone, as Linear's does for a
// selection of issues.
import type { PrSummary } from '../lib/model';
import { showToast } from '../ui/Toast';

/** Puts the PR's number, its title linked to it, or its URL on the clipboard, and says so in a toast. */
export async function copyPullRequest(pr: Pick<PrSummary, 'number' | 'title' | 'url'>, action: CopyAction): Promise<void> {
  const { data, subject } = pullRequestCopy(pr, action);
  try {
    // Only the focused document may write: a key typed on GitHub's page moves the focus here first (github.content.ts).
    await navigator.clipboard.write([new ClipboardItem(data)]);
    showToast(`Copied ${subject}`);
  } catch (reason) {
    showToast(`Could not copy ${subject}: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
  }
}

/**
 * Puts the PRs' numbers, URLs, titles, or titles linked to them on the clipboard in one write, and says so in a toast,
 * with how many more GitHub has that were not loaded (`notLoaded`), which the copy leaves out.
 */
export async function copyPullRequests(
  prs: ReadonlyArray<Pick<PrSummary, 'repo' | 'number' | 'title' | 'url'>>,
  action: CopyAction | 'copy-title',
  notLoaded: number,
): Promise<void> {
  const { data, subject } = pullRequestsCopy(prs, action);
  try {
    await navigator.clipboard.write([new ClipboardItem(data)]);
    showToast(`Copied ${subject}${notLoaded > 0 ? ` · ${notLoaded} not loaded` : ''}`);
  } catch (reason) {
    showToast(`Could not copy ${subject}: ${reason instanceof Error ? reason.message : String(reason)}`, 'danger');
  }
}

/** The copy shortcuts, in keybindings.ts's chord notation: `mod` is ⌘ on macOS and Ctrl elsewhere. */
export const COPY_KEYBINDINGS: ReadonlyArray<{ chord: string; action: CopyAction; label: string }> = [
  { chord: 'mod+.', action: 'copy-number', label: 'Copy PR number' },
  { chord: 'mod+c', action: 'copy-title-link', label: 'Copy title with link' },
  { chord: 'mod+,', action: 'copy-url', label: 'Copy URL' },
];

/**
 * What a copy puts on the clipboard, by type, and how its toast names it. GitHub links "#9003" to the PR within its
 * repository. The title goes as a link to the PR: an anchor for apps that paste rich text (Slack, Linear, Docs), and
 * Markdown for those that paste plain text.
 */
export function pullRequestCopy(pr: Pick<PrSummary, 'number' | 'title' | 'url'>, action: CopyAction): { data: Record<string, string>; subject: string } {
  switch (action) {
    case 'copy-number':
      return { data: { 'text/plain': `#${pr.number}` }, subject: `#${pr.number}` };
    case 'copy-title-link': {
      const anchor = Object.assign(document.createElement('a'), { href: pr.url, textContent: pr.title });
      // A long title is cut after its last whole word within 60 characters.
      const title = pr.title.length > 60 ? `${pr.title.slice(0, 61).replace(/\s+\S*$/, '')}…` : pr.title;
      return { data: { 'text/html': anchor.outerHTML, 'text/plain': `[${pr.title}](${pr.url})` }, subject: `link to “${title}”` };
    }
    case 'copy-url':
      return { data: { 'text/plain': pr.url }, subject: 'URL' };
  }
}

/**
 * What copying several PRs puts on the clipboard, in their order, and how its toast counts them. Their numbers go on one
 * line, as GitHub links "#9003" within its repository and "acme/api#91" anywhere, the latter once they come from more
 * than one repository; URLs and titles go one a line. Titles as links go as a bulleted list of links for apps that paste
 * rich text (Slack, Linear, Docs), and as a Markdown list for those that paste plain text.
 */
export function pullRequestsCopy(
  prs: ReadonlyArray<Pick<PrSummary, 'repo' | 'number' | 'title' | 'url'>>,
  action: CopyAction | 'copy-title',
): { data: Record<string, string>; subject: string } {
  const plural = prs.length === 1 ? '' : 's';
  switch (action) {
    case 'copy-number': {
      const repositories = new Set(prs.map((pr) => `${pr.repo.owner}/${pr.repo.name}`.toLowerCase()));
      return {
        data: { 'text/plain': prs.map((pr) => (repositories.size > 1 ? `${pr.repo.owner}/${pr.repo.name}#${pr.number}` : `#${pr.number}`)).join(', ') },
        subject: `${prs.length} PR ID${plural}`,
      };
    }
    case 'copy-url':
      return { data: { 'text/plain': prs.map((pr) => pr.url).join('\n') }, subject: `${prs.length} URL${plural}` };
    case 'copy-title':
      return { data: { 'text/plain': prs.map((pr) => pr.title).join('\n') }, subject: `${prs.length} title${plural}` };
    case 'copy-title-link': {
      const list = document.createElement('ul');
      for (const pr of prs) {
        const item = document.createElement('li');
        item.append(Object.assign(document.createElement('a'), { href: pr.url, textContent: pr.title }));
        list.append(item);
      }
      return {
        data: { 'text/html': list.outerHTML, 'text/plain': prs.map((pr) => `- [${pr.title}](${pr.url})`).join('\n') },
        subject: `${prs.length} link${plural}`,
      };
    }
  }
}

export type CopyAction = 'copy-number' | 'copy-title-link' | 'copy-url';
