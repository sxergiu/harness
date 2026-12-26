import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentRow, ForkRef } from '@harness/shared';

/**
 * Agents whose panes are gone. Herdr forgets them immediately; this remembers
 * enough to keep the row readable — chiefly the transcript path, since that is
 * where the feed and diff still come from.
 *
 * A flat JSON file rather than a database: it is one bounded list for one user
 * on one machine, and it is a cache. Losing it costs only the name/workspace
 * association of closed agents.
 */

const PATH = join(homedir(), '.harness', 'recent.json');
const LIMIT = 100;
type Source = 'pane' | 'archive';

/**
 * Bumped when the shape changes in a way an older reader would misread. Unlike
 * `projects.json`, an unversioned file is MIGRATED rather than discarded: the
 * bare array was this file's only format for its whole life, and the two
 * failures are not comparable. A grant misread hands an agent permission it was
 * never given; a cache misread shows a stale row. Losing a hundred of them for
 * nothing is the worse trade here.
 */
const VERSION = 1;

export class History {
  private rows: AgentRow[] = [];

  constructor() {
    try {
      this.rows = parse(readFileSync(PATH, 'utf8'));
    } catch { /* first run, or a file we can no longer read — start empty */ }
  }

  all(): AgentRow[] {
    return this.rows;
  }

  /**
   * Answers the id the browser should follow. A vanished pane is worth keeping
   * even just in memory. An archive is about to be deleted on the strength of
   * this answer, so leave it where it is if RECENT could not be written.
   */
  remember(row: AgentRow, source: Source = 'pane'): string | null {
    const rows = remembered(this.rows, row, source);
    if (!this.save(rows) && source === 'archive') return null;
    this.rows = rows;
    return rows[0].paneId;
  }

  /** Drop one closed agent from the list. */
  forget(paneId: string): void {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => r.paneId !== paneId);
    if (this.rows.length !== before) this.save();
  }

  /**
   * Drop them all. Irreversible — the association of a closed agent with its
   * name, space and transcript lives nowhere else. The transcripts themselves
   * stay on disk; only the way back to them is lost.
   */
  clear(): void {
    if (this.rows.length === 0) return;
    this.rows = [];
    this.save();
  }

  private save(rows = this.rows): boolean {
    try {
      mkdirSync(dirname(PATH), { recursive: true });
      writeFileSync(PATH, JSON.stringify({ version: VERSION, rows }, null, 2));
      return true;
    } catch {
      return false;
    }
  }
}

/** Most recently closed first. */
export function remembered(rows: AgentRow[], row: AgentRow, source: Source): AgentRow[] {
  // Herdr recycles pane ids. Reusing one here could displace a closed row or
  // hide the restored one behind a live pane. Every archive has a session id.
  const paneId = source === 'archive' ? `recent-${row.sessionUuid}` : row.paneId;
  // `aside` goes with `contendedWith`, and for the same reason: a fork's
  // status was a claim about now, and a closed agent cannot be forked again.
  // `forks` stays: it is a record of which sessions those forks ran under,
  // and the only way back to their transcripts once the panes are gone.
  const dead: AgentRow = { ...row, paneId, live: false, dormant: false, stalled: false, contendedWith: [], aside: null };
  return [dead, ...rows.filter((r) => r.paneId !== paneId)].slice(0, LIMIT);
}

/**
 * Takes the rows it can make sense of and drops the rest, rather than casting
 * the file and finding out in the browser. `paneId` and `name` are the two the
 * column cannot do without — one is the React key and what selection is keyed
 * on, the other is the only thing the row renders — so a row missing either
 * arrives as a blank entry that cannot be clicked or dismissed.
 *
 * Everything else is left unchecked on purpose. Validating the other twenty
 * fields would be restating `AgentRow` in a second place for a cache whose
 * every other field is already rendered defensively.
 *
 * FILLING IN a field is not validating one, and the nullable fields added after
 * this format existed are filled: a row written before them carries `undefined`
 * where `AgentRow` promises `string | null`. Nothing renders differently — all
 * are falsy, and a closed agent whose model we never read correctly shows none —
 * but the type is the contract every later reader works from, and one comparing
 * `model === null` on a remembered row would find a case the type says cannot
 * exist. Bumping `VERSION` is the other way to make this true and is the wrong
 * one: it would discard every remembered row to fix a field none of them renders.
 *
 * `alias` is filled rather than kept, and that is a statement: it belongs to a
 * LIVE pane, `agents()` is its only author, and a closed agent inherits nothing
 * from whoever holds that pane id next.
 *
 * `forks` is the one field read back by SHAPE rather than filled, and it is the
 * one step past the policy above: each entry's uuid is joined into a path on
 * disk (`transcriptPathFor`), where every other remembered field is only ever
 * rendered. A row from before the field reads as having none.
 */
export function parse(text: string): AgentRow[] {
  const doc = JSON.parse(text) as unknown;
  // A bare array is the pre-version format, and still readable.
  const rows = Array.isArray(doc)
    ? doc
    : typeof doc === 'object' && doc !== null && (doc as { version?: unknown }).version === VERSION
      ? (doc as { rows?: unknown }).rows
      : null;
  if (!Array.isArray(rows)) return [];
  return rows.map(normalise).filter((r): r is AgentRow => r !== null);
}

/** One remembered row as `parse` reads it — the archive reads its rows the same way. */
export function normalise(r: unknown): AgentRow | null {
  if (typeof r !== 'object' || r === null) return null;
  const row = r as AgentRow;
  if (typeof row.paneId !== 'string' || typeof row.name !== 'string') return null;
  return {
    ...row,
    model: row.model ?? null,
    effort: row.effort ?? null,
    forks: forksOf(row.forks),
    alias: null,
    launching: false,
    dormant: false,
    stalled: false,
  };
}

/** The fork records that are what `ForkRef` says, and nothing else. */
function forksOf(value: unknown): ForkRef[] {
  if (!Array.isArray(value)) return [];
  return value.filter((f: unknown): f is ForkRef =>
    typeof f === 'object' && f !== null
    && ((f as ForkRef).kind === 'aside' || (f as ForkRef).kind === 'run')
    && typeof (f as ForkRef).sessionUuid === 'string');
}
