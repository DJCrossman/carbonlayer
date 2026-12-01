// A person's or team's name linking to their page on GitHub, as every name on GitHub's PR page does. It looks like the
// text around it until the pointer is on it, then like GitHub's own author links (Link--primary): accent, underlined.
import type { UserRef } from '../lib/model';
import { followLink } from './navigation';
import './page.css';

export function ProfileLink({ user }: { user: UserRef }) {
  // A team GitHub named by its slug alone, or Copilot, has no page to link (githubReviewer, githubUser): its name stays text.
  if (!user.url) return user.login;
  return (
    <a
      className="pr-profile-link"
      href={user.url}
      onClick={(event) => {
        // A click with ⌘, Ctrl, Shift or Alt, or another button, is the browser's: a new tab or window, or a download.
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        // In this tab, as GitHub's own link opens it; inside the frame a bare link would move the frame instead.
        event.preventDefault();
        followLink(event.currentTarget.href);
      }}
    >
      {user.login}
    </a>
  );
}
