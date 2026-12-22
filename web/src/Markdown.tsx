import { CodeBlock, type ShellRunner } from './CodeBlock.js';
import { fileRef, type FileViewer } from './fileRef.js';
import { ExternalLink, Linkified, urlOf } from './links.js';
import { Reveal } from './Reveal.js';

/**
 * Deliberately tiny markdown renderer — enough to make SPEC.md readable when
 * judging an interview's output, without pulling in a dependency. Handles
 * headings, bullets, inline code, bold, fenced code, pipe tables, and
 * paragraphs. Anything else renders as plain text rather than breaking.
 *
 * `viewer` makes a code span that names a file clickable. Optional, so prose
 * with nowhere to open a file into still renders — and threaded as a prop rather
 * than through a context, which this codebase has none of.
 *
 * `runner` makes a shell block runnable in the run fork, threaded the same way and
 * for the same reason.
 */
export function Markdown(
  { source, viewer, runner }: { source: string; viewer?: FileViewer; runner?: ShellRunner },
): React.ReactElement {
  const blocks: React.ReactElement[] = [];
  const lines = source.split('\n');
  let list: string[] = [];
  let para: string[] = [];
  let fence: { lang: string; lines: string[] } | null = null;
  let table: string[][] | null = null;

  const flushList = (): void => {
    if (!list.length) return;
    blocks.push(
      <ul key={blocks.length} className="mb-3 ml-5 list-disc space-y-1">
        {list.map((item, i) => (
          <li key={i} className="text-sm text-neutral-300">{inline(item, viewer)}</li>
        ))}
      </ul>,
    );
    list = [];
  };
  const flushPara = (): void => {
    if (!para.length) return;
    blocks.push(
      <p key={blocks.length} className="mb-3 text-sm leading-relaxed text-neutral-300">
        {inline(para.join(' '), viewer)}
      </p>,
    );
    para = [];
  };
  const flushTable = (): void => {
    if (!table) return;
    blocks.push(<Table key={blocks.length} rows={table} viewer={viewer} />);
    table = null;
  };
  const flush = (): void => { flushList(); flushPara(); flushTable(); };
  const flushFence = (): void => {
    if (!fence) return;
    blocks.push(
      <CodeBlock
        key={blocks.length}
        code={fence.lines.join('\n')}
        language={fence.lang || null}
        runner={runner}
      />,
    );
    fence = null;
  };

  for (const raw of lines) {
    const line = raw.trimEnd();

    // Fences are settled before anything else: inside one, a leading `#` is a
    // comment and a leading `-` is a flag, not a heading and not a bullet.
    const mark = /^\s*```(.*)$/.exec(line);
    if (fence) {
      // `line` and not `line.trim()`: leading whitespace is content in code,
      // which is the one thing the paragraph path below is free to throw away.
      if (mark) flushFence();
      else fence.lines.push(line);
      continue;
    }
    if (mark) {
      flush();
      // The info string can carry more than a language: ```ts title=x
      fence = { lang: mark[1].trim().split(/\s+/)[0].toLowerCase(), lines: [] };
      continue;
    }

    if (!line.trim()) { flush(); continue; }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      const text = heading[2];
      const cls = level === 1
        ? 'mt-1 mb-3 text-xl font-semibold tracking-tight text-neutral-100'
        : level === 2
          ? 'mt-6 mb-2 border-b border-neutral-800 pb-1 text-sm font-semibold uppercase tracking-wider text-neutral-400'
          : 'mt-4 mb-1 font-medium text-neutral-100';
      blocks.push(<div key={blocks.length} className={cls}>{inline(text, viewer)}</div>);
      continue;
    }

    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) { flushPara(); flushTable(); list.push(bullet[1]); continue; }

    // A table is a run of pipe lines. Left as paragraph text, its rows joined
    // into one line of pipes — which is what every comparison an agent wrote
    // as a table looked like.
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushList(); flushPara();
      (table ??= []).push(cells(line));
      continue;
    }

    flushList(); flushTable();
    para.push(line.trim());
  }
  flush();
  // An unterminated fence still renders as code rather than vanishing.
  flushFence();

  return <div>{blocks}</div>;
}

/**
 * One pipe line's cells, with the outer pipes dropped. A `\|` is a pipe inside
 * a cell, which is how a table holds `a | b` in a code span.
 */
function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, '|').trim());
}

/** The `|---|:--:|--:|` line under a header row, read for the alignment it sets. */
const ALIGN_ROW = /^:?-+:?$/;

function alignmentOf(cell: string): 'left' | 'center' | 'right' | null {
  if (!ALIGN_ROW.test(cell)) return null;
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  return left && right ? 'center' : right ? 'right' : 'left';
}

/**
 * The first row is the header only when a separator row follows it, as in GFM.
 * Rows without one still render as a table — the lines are already split into
 * cells, and a paragraph of pipes is the one thing this exists to avoid.
 *
 * It scrolls sideways in its own box rather than widening the feed: a wide
 * comparison is the common case, and the column beside it must not move.
 */
function Table({ rows, viewer }: { rows: string[][]; viewer?: FileViewer }): React.ReactElement {
  const aligns = rows[1]?.map(alignmentOf) ?? [];
  const hasHeader = rows.length > 1 && aligns.length > 0 && aligns.every((a) => a !== null);
  const header = hasHeader ? rows[0] : null;
  const body = hasHeader ? rows.slice(2) : rows;
  const alignOf = (i: number): string => {
    const a = hasHeader ? aligns[i] : null;
    return a === 'right' ? 'text-right' : a === 'center' ? 'text-center' : 'text-left';
  };
  return (
    <div className="mb-3 overflow-x-auto">
      <table className="text-sm text-neutral-300">
        {header && (
          <thead>
            <tr>
              {header.map((cell, i) => (
                <th
                  key={i}
                  className={`whitespace-nowrap border-b border-neutral-700 px-2 py-1 align-bottom font-semibold text-neutral-100 ${alignOf(i)}`}
                >
                  {inline(cell, viewer)}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {body.map((row, r) => (
            <tr key={r}>
              {row.map((cell, i) => (
                <td key={i} className={`border-b border-neutral-800 px-2 py-1 align-top ${alignOf(i)}`}>
                  {inline(cell, viewer)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * `code`, **bold**, [links](url), and bare text. A code span naming a file opens
 * it; one holding only a URL, and any URL in the bare text, opens a tab.
 */
function inline(text: string, viewer?: FileViewer): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  // One level of parens inside the href, so `wiki/Foo_(bar)` survives whole.
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/(?:[^\s()]|\([^\s()]*\))+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) out.push(<Linkified key={out.length} text={text.slice(last, m.index)} />);
    const token = m[0];
    if (token.startsWith('[')) {
      // The label is not recursed: a URL in it would nest one link in another.
      const split = token.indexOf('](');
      out.push(
        <ExternalLink key={out.length} href={token.slice(split + 2, -1)}>
          {token.slice(1, split)}
        </ExternalLink>,
      );
    } else if (token.startsWith('`')) {
      const body = token.slice(1, -1);
      const url = urlOf(body);
      const ref = !url && viewer ? fileRef(body, viewer.cwd) : null;
      // A dotted underline rather than a colour of its own: the span is already
      // amber, and the amber band means something here (warnings, contention).
      // A `button` is valid inside the `p`, `li` and heading `div` above it.
      out.push(
        ref && viewer
          ? (
            // The ↗ only on hover: one beside every file an agent names is noise
            // across a whole feed. Opacity rather than `hidden`, so showing it
            // does not reflow the line under the pointer.
            <span key={out.length} className="group/file">
              <button
                onClick={() => viewer.open(ref)}
                title={`Open ${ref}`}
                className="rounded bg-neutral-800 px-1 py-0.5 text-[12px] text-amber-200 underline decoration-dotted underline-offset-2 hover:text-amber-100"
              >
                {body}
              </button>
              <Reveal path={ref} viewer={viewer} className="ml-0.5 opacity-0 group-hover/file:opacity-100 focus:opacity-100" />
            </span>
          )
          : url
          ? (
            <ExternalLink
              key={out.length}
              href={url}
              className="rounded bg-neutral-800 px-1 py-0.5 text-[12px] text-amber-200 hover:text-amber-100"
            >
              {body}
            </ExternalLink>
          )
          : (
            <code key={out.length} className="rounded bg-neutral-800 px-1 py-0.5 text-[12px] text-amber-200">
              {body}
            </code>
          ),
      );
    } else {
      // Recursed, because **`path`** is how a file usually gets named in a
      // summary and the bold branch wins that token whole — so without this the
      // backticks render literally and the path inside is never offered as a
      // link. Terminates: the bold body cannot contain a `*`, so the inner pass
      // finds no bold of its own.
      out.push(
        <strong key={out.length} className="font-semibold text-neutral-100">
          {inline(token.slice(2, -2), viewer)}
        </strong>,
      );
    }
    last = m.index + token.length;
  }
  if (last < text.length) out.push(<Linkified key={out.length} text={text.slice(last)} />);
  return out;
}
