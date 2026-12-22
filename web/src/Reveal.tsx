import type { FileViewer } from './fileRef.js';

/** The page and the server are one machine, so the browser's OS names the server's file manager. */
const MANAGER = /Mac/.test(navigator.platform) ? 'Finder'
  : /Win/.test(navigator.platform) ? 'Explorer'
  : 'the file manager';

/**
 * ↗, one click from a file reference to that file selected in the OS file
 * manager. A `span` and not a `button`: a tool row's head already renders
 * inside one, and a nested button is invalid. `stopPropagation` keeps the click
 * off that row's toggle and off the reference's own click, which opens the
 * file panel instead.
 */
export function Reveal(
  { path, viewer, className = '' }: { path: string; viewer: FileViewer; className?: string },
): React.ReactElement {
  const go = (e: React.SyntheticEvent): void => {
    e.stopPropagation();
    viewer.reveal(path);
  };
  return (
    <span
      role="button"
      tabIndex={0}
      onClick={go}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        go(e);
      }}
      title={`Show ${path} in ${MANAGER}`}
      className={`cursor-pointer text-neutral-500 hover:text-neutral-200 ${className}`}
    >
      ↗
    </span>
  );
}
