import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentRow, ArchiveView } from '@harness/shared';
import { normalise } from './history.js';
import { log } from './log.js';
import { UUID, summaryPathOf } from './summary.js';
import { besideTranscript } from './transcript.js';

/**
 * Conversations the human chose to keep. RECENT is a cache that rolls over at
 * 100 and points at transcripts Claude Code prunes on a timer (invariant 9), so
 * an archive that only held the path would break within weeks: this COPIES the
 * transcript, its sibling directory (subagents), each fork's transcript and the
 * summary into `~/.harness/archive/<uuid>/`, laid out as Claude's project
 * directory is, so every reader that derives a path from a transcript path —
 * `subagentDirFor`, `besideTranscript` — finds the copy without knowing it is one.
 *
 * The third stance among the stored files, beside `projects.json`'s discard and
 * `recent.json`'s migrate: an entry this cannot read is LEFT ON DISK AND
 * REPORTED. It holds what somebody deliberately kept, and the copy may be the
 * only one left, so neither dropping it nor guessing at it is acceptable. There
 * is no shared index — each entry is its own directory — so no rewrite of one
 * can lose another.
 */

const ROOT = join(homedir(), '.harness', 'archive');
const VERSION = 1;
const ENTRY = 'entry.json';
const SUMMARY = 'summary.md';
export const ARCHIVE_PREFIX = 'archive-';

interface Kept {
  dir: string;
  /** The row as it was when archived — original pane id and paths, for unarchiving. */
  original: AgentRow;
  served: AgentRow;
  archivedAt: string;
}

export class Archive {
  private kept = new Map<string, Kept>();
  private unreadable: string[] = [];

  constructor(private readonly root: string = ROOT) {
    let names: string[] = [];
    try {
      names = readdirSync(root);
    } catch { /* first run — nothing archived */ }
    for (const name of names) {
      // A dot-name is a copy still in progress, or one a crash left half done.
      if (name.startsWith('.')) continue;
      const dir = join(root, name);
      let text: string | null = null;
      try {
        text = readFileSync(join(dir, ENTRY), 'utf8');
      } catch { /* reported below */ }
      const entry = text === null ? null : parseEntry(dir, name, text, existsSync(join(dir, `${name}.jsonl`)));
      if (entry) this.kept.set(entry.served.paneId, entry);
      else {
        this.unreadable.push(dir);
        log(`archive: left unreadable entry in place: ${dir}`);
      }
    }
  }

  view(): ArchiveView {
    const rows = [...this.kept.values()]
      .sort((a, b) => b.archivedAt.localeCompare(a.archivedAt))
      .map((k) => k.served);
    return { rows, unreadable: this.unreadable };
  }

  row(paneId: string): AgentRow | undefined {
    return this.kept.get(paneId)?.served;
  }

  original(paneId: string): AgentRow | undefined {
    return this.kept.get(paneId)?.original;
  }

  /** The copy of the session's summary, which nothing writes after the archive. */
  summaryPath(paneId: string): string | undefined {
    const k = this.kept.get(paneId);
    return k && join(k.dir, SUMMARY);
  }

  /**
   * Copies a closed conversation in and answers its archived row. Built in a
   * dot-named directory and renamed into place with its entry written LAST, so a
   * copy interrupted halfway never reads as an entry.
   */
  add(row: AgentRow): AgentRow {
    const plan = copyPlan(row, summaryPathOf(row.sessionUuid ?? ''));
    if (!plan || !row.transcriptPath || !existsSync(row.transcriptPath)) {
      throw new Error("this conversation's transcript is no longer on disk, so there is nothing to archive");
    }
    const uuid = row.sessionUuid!;
    const dir = join(this.root, uuid);
    if (existsSync(dir)) throw new Error('this conversation is already archived');

    const partial = join(this.root, `.${uuid}.partial`);
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(partial, { recursive: true });
    for (const [from, to] of plan) {
      if (existsSync(from)) cpSync(from, join(partial, to), { recursive: true });
    }
    const archivedAt = new Date().toISOString();
    writeFileSync(join(partial, ENTRY), JSON.stringify({ version: VERSION, archivedAt, row }, null, 2));
    renameSync(partial, dir);

    const entry = parseEntry(dir, uuid, readFileSync(join(dir, ENTRY), 'utf8'), true)!;
    this.kept.set(entry.served.paneId, entry);
    return entry.served;
  }

  /** Deletes the copy. It may be the only one left, which is why the browser asks first. */
  remove(paneId: string): void {
    const k = this.kept.get(paneId);
    if (!k) return;
    rmSync(k.dir, { recursive: true, force: true });
    this.kept.delete(paneId);
  }
}

/**
 * What to copy, as [source, name inside the archive entry] — pure, because a
 * fork's session id is joined into a WRITE path here, and `forksOf` checks only
 * that it is a string. One that is not a uuid is left out rather than trusted.
 * Null when the row has no session to name the entry by.
 */
export function copyPlan(row: AgentRow, summaryPath: string): Array<[string, string]> | null {
  const uuid = row.sessionUuid;
  if (!uuid || !UUID.test(uuid) || !row.transcriptPath) return null;
  const plan: Array<[string, string]> = [
    [row.transcriptPath, `${uuid}.jsonl`],
    [row.transcriptPath.replace(/\.jsonl$/, ''), uuid],
    [summaryPath, SUMMARY],
  ];
  for (const f of row.forks) {
    if (UUID.test(f.sessionUuid)) plan.push([besideTranscript(row.transcriptPath, f.sessionUuid), `${f.sessionUuid}.jsonl`]);
  }
  return plan;
}

/**
 * One entry, or null when it cannot be trusted: unparseable, another version, a
 * row `normalise` refuses, a session that is not the directory's own name, or a
 * transcript copy that is missing. The row served points at the COPY — the path
 * stored in the entry is the original, which pruning will have taken.
 */
export function parseEntry(dir: string, name: string, text: string, copyExists: boolean): Kept | null {
  let doc: { version?: unknown; archivedAt?: unknown; row?: unknown };
  try {
    doc = JSON.parse(text) as typeof doc;
  } catch {
    return null;
  }
  if (typeof doc !== 'object' || doc === null || doc.version !== VERSION) return null;
  const original = normalise(doc.row);
  if (!original || original.sessionUuid !== name || !copyExists) return null;
  return {
    dir,
    original,
    archivedAt: typeof doc.archivedAt === 'string' ? doc.archivedAt : '',
    served: {
      ...original,
      paneId: `${ARCHIVE_PREFIX}${name}`,
      transcriptPath: join(dir, `${name}.jsonl`),
      live: false,
      dormant: false,
      stalled: false,
      contendedWith: [],
      aside: null,
    },
  };
}
