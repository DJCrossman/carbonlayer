// A row of the stack card whose PR has not arrived: its dot on the rail, and skeletons where its author, number and title
// go. The card draws three while the stack loads, and one for each fork a first chunk left out until the rest arrives.
import { Skeleton } from '../ui/Skeleton';

/** With `fork`, indented on a short rail of its own, as a fork's row is. */
export function StackRowSkeleton({ titleWidth, fork }: { titleWidth: string; fork?: boolean }) {
  return (
    <li className={fork ? 'stack-row is-fork' : 'stack-row'}>
      <span className="stack-dot" />
      <span className="stack-author">
        <Skeleton width={16} height={16} />
      </span>
      <Skeleton width={28} height={10} />
      <Skeleton width={titleWidth} height={10} />
    </li>
  );
}
