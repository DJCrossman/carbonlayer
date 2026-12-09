import { describe, expect, it } from 'vitest';
import { pullRequestCopy, pullRequestsCopy } from './copy-pull-request';

const pr = { number: 9003, title: 'Fix the parcs adapter', url: 'https://github.com/acme/widgets/pull/9003' };

describe('pullRequestCopy', () => {
  it('copies the number the way GitHub links it within the repository', () => {
    expect(pullRequestCopy(pr, 'copy-number')).toEqual({ data: { 'text/plain': '#9003' }, subject: '#9003' });
  });

  it('copies the title as a link: an anchor for rich text, Markdown for plain text', () => {
    expect(pullRequestCopy(pr, 'copy-title-link')).toEqual({
      data: {
        'text/html': '<a href="https://github.com/acme/widgets/pull/9003">Fix the parcs adapter</a>',
        'text/plain': '[Fix the parcs adapter](https://github.com/acme/widgets/pull/9003)',
      },
      subject: 'link to “Fix the parcs adapter”',
    });
  });

  it('escapes the title in the anchor', () => {
    const { data } = pullRequestCopy({ ...pr, title: 'Render <Diff> & "quotes"' }, 'copy-title-link');
    expect(data['text/html']).toBe('<a href="https://github.com/acme/widgets/pull/9003">Render &lt;Diff&gt; &amp; "quotes"</a>');
    expect(data['text/plain']).toBe('[Render <Diff> & "quotes"](https://github.com/acme/widgets/pull/9003)');
  });

  it('shortens a long title in the toast to its whole words, never on the clipboard', () => {
    const title = 'Migrate session storage from Redis to DynamoDB with dual writes and a kill switch';
    const { data, subject } = pullRequestCopy({ ...pr, title }, 'copy-title-link');
    expect(subject).toBe('link to “Migrate session storage from Redis to DynamoDB with dual…”');
    expect(data['text/plain']).toBe(`[${title}](${pr.url})`);
  });

  it('copies the URL', () => {
    expect(pullRequestCopy(pr, 'copy-url')).toEqual({ data: { 'text/plain': 'https://github.com/acme/widgets/pull/9003' }, subject: 'URL' });
  });
});

describe('pullRequestsCopy', () => {
  const parcs = { repo: { owner: 'acme', name: 'widgets' }, ...pr };
  const widgets = [parcs, { repo: { owner: 'acme', name: 'widgets' }, number: 9004, title: 'Add focus ring tokens', url: 'https://github.com/acme/widgets/pull/9004' }];

  it('copies the numbers on one line, as GitHub links them within their repository', () => {
    expect(pullRequestsCopy(widgets, 'copy-number')).toEqual({ data: { 'text/plain': '#9003, #9004' }, subject: '2 PR IDs' });
  });

  it('names the repository with each number once they come from more than one', () => {
    const api = { repo: { owner: 'acme', name: 'api' }, number: 91, title: 'Return 409 on a reused idempotency key', url: 'https://github.com/acme/api/pull/91' };
    expect(pullRequestsCopy([parcs, api], 'copy-number').data).toEqual({ 'text/plain': 'acme/widgets#9003, acme/api#91' });
  });

  it('copies the URLs one a line', () => {
    expect(pullRequestsCopy(widgets, 'copy-url')).toEqual({
      data: { 'text/plain': 'https://github.com/acme/widgets/pull/9003\nhttps://github.com/acme/widgets/pull/9004' },
      subject: '2 URLs',
    });
  });

  it('copies the titles one a line', () => {
    expect(pullRequestsCopy(widgets, 'copy-title')).toEqual({ data: { 'text/plain': 'Fix the parcs adapter\nAdd focus ring tokens' }, subject: '2 titles' });
  });

  it('copies the titles as links: a list of anchors for rich text, a Markdown list for plain text', () => {
    expect(pullRequestsCopy(widgets, 'copy-title-link')).toEqual({
      data: {
        'text/html':
          '<ul><li><a href="https://github.com/acme/widgets/pull/9003">Fix the parcs adapter</a></li><li><a href="https://github.com/acme/widgets/pull/9004">Add focus ring tokens</a></li></ul>',
        'text/plain': '- [Fix the parcs adapter](https://github.com/acme/widgets/pull/9003)\n- [Add focus ring tokens](https://github.com/acme/widgets/pull/9004)',
      },
      subject: '2 links',
    });
  });

  it('escapes the titles in the list', () => {
    const { data } = pullRequestsCopy([{ ...parcs, title: 'Render <Diff> & "quotes"' }], 'copy-title-link');
    expect(data['text/html']).toBe('<ul><li><a href="https://github.com/acme/widgets/pull/9003">Render &lt;Diff&gt; &amp; "quotes"</a></li></ul>');
  });

  it('counts one PR in the singular', () => {
    expect(pullRequestsCopy([parcs], 'copy-number')).toEqual({ data: { 'text/plain': '#9003' }, subject: '1 PR ID' });
  });
});
