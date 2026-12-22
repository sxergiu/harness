import { useEffect, useState } from 'react';
import type { FileCandidates, FileContent } from '@harness/shared';
import type { FileViewer } from './fileRef.js';
import { highlight } from './highlight.js';
import { Markdown } from './Markdown.js';
import { Reveal } from './Reveal.js';
import { Spinner } from './Status.js';
import { useApi } from './useHarness.js';

/**
 * A file the agent referenced, read from disk, one of a stack in the column beside
 * the fork panel. Shaped like that panel deliberately — the two sit side by side,
 * so they must not look like two different kinds of thing.
 *
 * Markdown renders as prose, because reading it is the point; everything else is
 * highlighted source. The `source` toggle exists for the one case where prose is
 * not what you want — checking exactly what a file says, rather than what it
 * looks like rendered.
 *
 * It does NOT refetch on the board's tick, unlike every other panel here. A file
 * has no new content arriving to justify it, and one reloading under a reader
 * fights the scroll; `↻` is how you ask for the current state.
 */
export function FileView(
  { paneId, path, viewer, onClose }: {
    paneId: string;
    path: string;
    viewer: FileViewer;
    onClose: () => void;
  },
): React.ReactElement {
  const { get } = useApi();
  const [file, setFile] = useState<FileContent | null>(null);
  /** Set when the reference names several files. Choosing one REPLACES this
   * panel: the list has done its job, and left open it holds a file slot. */
  const [candidates, setCandidates] = useState<string[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Bumped by `↻`, which is the only thing that refetches. */
  const [reload, setReload] = useState(0);
  const [raw, setRaw] = useState(false);

  useEffect(() => {
    let live = true;
    setFailed(null);
    setCandidates(null);
    void get<FileContent | FileCandidates>(`/api/agents/${paneId}/file?path=${encodeURIComponent(path)}`)
      .then((f) => {
        if (!live) return;
        if ('candidates' in f) setCandidates(f.candidates);
        else setFile(f);
      })
      .catch((e: Error) => { if (live) setFailed(e.message); });
    return () => { live = false; };
  }, [get, paneId, path, reload]);

  // A failed REFRESH keeps what is already on screen, the way the diff tab's
  // does: the content is real, just not current. It cannot be another file's —
  // the caller keys this panel on the path, so a different file is a fresh
  // mount rather than new content under an old heading.
  const markdown = file?.language === 'markdown';

  return (
    <div className="flex h-full min-h-0 flex-col border-l border-neutral-800 text-xs">
      <div className="flex shrink-0 items-center gap-2 border-b border-neutral-800 px-2 py-1.5">
        <span className="min-w-0 flex-1 truncate text-neutral-400" title={file?.path ?? path}>
          {file?.relPath ?? path}
        </span>
        {!file && !candidates && !failed && <Spinner />}
        {markdown && (
          <button
            onClick={() => setRaw(!raw)}
            className={raw ? 'text-neutral-200' : 'text-neutral-500 hover:text-neutral-200'}
            title={raw ? 'Render this markdown' : 'Show the file as it is written'}
          >
            {raw ? 'rendered' : 'source'}
          </button>
        )}
        {/* The resolved path, so a bare `index.ts` the panel found is the one shown. */}
        {file && <Reveal path={file.relPath} viewer={viewer} />}
        <button
          onClick={() => setReload((n) => n + 1)}
          className="text-neutral-500 hover:text-neutral-200"
          title="Read this file again — it is not refreshed on its own"
        >
          ↻
        </button>
        <button onClick={onClose} className="text-neutral-500 hover:text-neutral-200" title="Close">
          ×
        </button>
      </div>

      {failed && (
        <div className="shrink-0 bg-amber-900/30 px-2 py-1 text-amber-300">
          {file ? `showing the last read — refresh failed: ${failed}` : failed}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {!file && candidates && (
          <div className="px-2 py-1.5">
            <p className="mb-1 text-neutral-500">
              {candidates.length} files end in <code>{path}</code>
            </p>
            {candidates.map((c) => (
              <button
                key={c}
                onClick={() => { onClose(); viewer.open(c); }}
                className="block text-left text-neutral-400 underline decoration-dotted underline-offset-2 hover:text-neutral-200"
                title={`Open ${c}`}
              >
                {c}
              </button>
            ))}
          </div>
        )}
        {file?.image && (
          // Fetched by `<img>` and never inlined: an SVG drawn this way runs no
          // script, which is the whole of what makes serving one safe. Keyed on
          // `reload` so ↻ reads the file again rather than the browser's copy.
          <img
            key={reload}
            src={`/api/agents/${paneId}/file/raw?path=${encodeURIComponent(file.path)}&r=${reload}`}
            alt={file.relPath}
            className="m-2 max-w-[calc(100%-1rem)] bg-[repeating-conic-gradient(var(--color-neutral-800)_0_25%,transparent_0_50%)] bg-[length:16px_16px]"
          />
        )}
        {file && !file.image && (markdown && !raw
          // Threaded on, so a reference inside a document opens the next one.
          ? <div className="px-2 py-1.5"><Markdown source={file.content} viewer={viewer} /></div>
          : (
            // The panel's own `pre` rather than `CodeBlock`: that one caps at
            // `max-h-80` inside a panel the height of the window, and its header
            // would put a second language bar directly under this one.
            <pre className="px-2 py-1.5 font-mono text-[12px] leading-[1.45] text-neutral-300">
              <code
                dangerouslySetInnerHTML={{ __html: highlight(file.content, file.language) }}
              />
            </pre>
          ))}
      </div>
    </div>
  );
}
