import {
  closeSync, existsSync, openSync, readdirSync, readSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  aliasRuns, transportError, type AgentStatus, type ContextUse, type FeedEntry, type FeedImage, type FeedTurn,
  type SubagentRow,
} from '@harness/shared';
import { configuredAlias } from './claudeFiles.js';
import { sqlOf } from './sql.js';

/**
 * Claude Code's own transcripts are the content half of the board. Herdr tells
 * us an agent exists and what its session id is; everything the agent actually
 * said or did is read from here.
 *
 * Nothing in this file may assume the transcript exists. It is pruned on a
 * retention timer, so "missing" is a normal state, not an error.
 */

export interface Entry {
  type?: string;
  /**
   * Stable across a `--fork-session`: the fork rewrites the parent's history
   * under a new session id but keeps every entry's uuid, which is what lets an
   * aside tell its own exchange from the conversation it inherited. Absent on
   * the bookkeeping types — `ai-title`, `mode`, `permission-mode`,
   * `last-prompt`, `file-history-snapshot` — which the fork writes fresh copies
   * of, so any comparison must skip the entries that have none.
   */
  uuid?: string;
  message?: { role?: string; content?: unknown; usage?: Usage; model?: string };
  /**
   * Top level, unlike the model beside it, and written only on `assistant`
   * entries. Absent whenever the model has no effort level to record — measured
   * on real `claude-haiku-4-5` requests, which carry none at all.
   */
  effort?: string;
  toolUseResult?: unknown;
  attachment?: unknown;
  timestamp?: string;
  isSidechain?: boolean;
  /** Set by Claude Code on its own generated `user` entries, not the human's. */
  isMeta?: boolean;
  /**
   * Who a `user` entry came from, where Claude Code says. Undocumented like
   * `goal_status`, so it is only ever read through `machineOrigin`.
   */
  origin?: unknown;
  /**
   * Set on an `assistant` entry Claude Code wrote in place of a response
   * because the request failed. The text is the whole error.
   */
  isApiErrorMessage?: boolean;
  /** On a SUBAGENT's assistant entries: which agent type produced it. */
  attributionAgent?: unknown;
  /** `system` entries carry their text here rather than under `message`. */
  content?: unknown;
  /** `local_command` marks a slash command recorded as a `system` entry. */
  subtype?: string;
}

/**
 * What one request cost. Recorded on every real `assistant` entry; an entry
 * Claude Code wrote in place of a failed response carries a synthetic all-zero
 * one, which is why every reader here ignores zeros rather than trusting them.
 */
interface Usage {
  input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** An active `/goal`: Claude keeps working until the condition is judged met. */
export interface Goal {
  condition: string;
  met: boolean;
}

/** The newest `/feature` or `/investigate`: one slot, and the later one wins. */
export interface Assignment {
  kind: 'feature' | 'investigate';
  text: string;
  /**
   * Where in the transcript it was set. Only the board uses it, to count what
   * has been written SINCE — the session-wide count would charge an
   * investigation with the writes of the feature it replaced.
   */
  at: number;
}

/**
 * `/Users/x/repos/web.app` → `-Users-x-repos-web-app`. Dots become dashes too.
 *
 * The drive letter and the backslash are here for Windows, where `C:\Users\x`
 * becomes `C--Users-x` — INFERRED from the rule the POSIX shapes on disk imply
 * (a separator and a dot both map to a dash, so the colon and the backslash are
 * the same class of thing) rather than measured, because nothing here has run on
 * Windows. It is worth stating what a wrong guess costs: the path simply does not
 * exist, every feed and every changelist is empty, and nothing reports an error —
 * a missing transcript is a normal state (invariant 9). Only characters Claude
 * Code cannot leave intact are touched: widening this to every non-alphanumeric
 * would take underscores and spaces with it, which is a claim about macOS paths
 * that nobody has checked.
 */
export function slugForCwd(cwd: string): string {
  return cwd.replace(/[/.\\:]/g, '-');
}

export function transcriptPathFor(cwd: string, sessionUuid: string): string | null {
  const path = join(homedir(), '.claude', 'projects', slugForCwd(cwd), `${sessionUuid}.jsonl`);
  return existsSync(path) ? path : null;
}

/**
 * Another session's transcript in the same directory as this one — a fork's,
 * which runs in its parent's cwd. Off the parent's own path rather than its cwd,
 * so an archived parent finds the archived fork beside it.
 */
export function besideTranscript(transcriptPath: string, sessionUuid: string): string {
  return join(dirname(transcriptPath), `${sessionUuid}.jsonl`);
}

/** Subagent transcripts live beside the parent, under a directory named for it. */
export function subagentDirFor(transcriptPath: string): string {
  return join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents');
}

export function subagentPathFor(transcriptPath: string, agentId: string): string | null {
  const path = join(subagentDirFor(transcriptPath), `agent-${agentId}.jsonl`);
  return existsSync(path) ? path : null;
}

// ---------------------------------------------------------------------------
// Incremental reading
// ---------------------------------------------------------------------------

interface Cached {
  /** Byte offset just past the last complete line we consumed. */
  offset: number;
  entries: Entry[];
}

/**
 * Parses each transcript once and then only its appended tail. Board refreshes
 * touch every live agent, and re-parsing a megabyte per event would not hold up.
 */
export class Transcripts {
  private cache = new Map<string, Cached>();

  entries(path: string): Entry[] {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      this.cache.delete(path);
      return [];
    }

    let c = this.cache.get(path);
    // A shrunken file is a different file: /clear, or a prune-and-rewrite.
    if (!c || size < c.offset) {
      c = { offset: 0, entries: [] };
      this.cache.set(path, c);
    }
    if (size === c.offset) return c.entries;

    const buf = Buffer.allocUnsafe(size - c.offset);
    let fd: number | null = null;
    try {
      fd = openSync(path, 'r');
      readSync(fd, buf, 0, buf.length, c.offset);
    } catch {
      return c.entries;
    } finally {
      if (fd !== null) closeSync(fd);
    }

    // Stop at the last newline: the tail may be a half-written line, and
    // cutting mid-character would corrupt the UTF-8 decode of the next read.
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) return c.entries;

    for (const line of buf.subarray(0, end + 1).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        c.entries.push(JSON.parse(line) as Entry);
      } catch { /* a torn line; the next read will not include it */ }
    }
    c.offset += end + 1;
    return c.entries;
  }

  forget(path: string): void {
    this.cache.delete(path);
  }
}

// ---------------------------------------------------------------------------
// Content blocks
// ---------------------------------------------------------------------------

interface Block {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  id?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  /** An `image` block's bytes, which arrive base64 inline. */
  source?: { type?: string; media_type?: string; data?: string };
}

function blocks(e: Entry): Block[] {
  const c = e.message?.content;
  return Array.isArray(c) ? (c as Block[]) : [];
}

/**
 * A `user` entry the human did not type, and `isMeta` does not mark.
 *
 * A background task finishing and a subagent handing back are both written as
 * ordinary `user` entries with a bare string — `<task-notification>…` and the
 * hand-back report — and neither carries `isMeta`, so each read as a prompt the
 * human had typed, and each opened a turn. Measured on 2.1.x, every user entry
 * carries `origin.kind`: `human` for the typed prompt, `task-notification`,
 * `peer` (with `handback: true`) and `auto-continuation` for the rest. The
 * field is undocumented, so it is read defensively: no `origin`, or one with no
 * `kind`, is an older Claude Code and still counts as the human.
 */
function machineOrigin(e: Entry): boolean {
  const o = e.origin;
  if (typeof o !== 'object' || o === null) return false;
  const kind = (o as { kind?: unknown }).kind;
  return typeof kind === 'string' && kind !== 'human';
}

/** User content is sometimes a bare string rather than an array of blocks. */
function userText(e: Entry): string | null {
  const c = e.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return null;
  const text = (c as Block[]).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n');
  return text.trim() ? text : null;
}

// ---------------------------------------------------------------------------
// Board fields
// ---------------------------------------------------------------------------

/** The two context windows Claude Code runs with. `[1m]` in a model id picks the second. */
const WINDOW = 200_000;
const WINDOW_1M = 1_000_000;

/**
 * The model the agent's newest request actually ran on, as the transcript
 * records it. A SUBAGENT's requests carry its own model, so an unfiltered read
 * would report the subagent's — `contextOf`'s trap, in a place where the wrong
 * answer is a plausible model name rather than a number out of range.
 */
export function modelOf(entries: Entry[]): string | null {
  return lastRequest(entries)?.message?.model ?? null;
}

/**
 * Whether a request that ran AFTER `since` ran on something other than `alias` —
 * which is the only evidence there is that a remembered alias has stopped being
 * true of the pane.
 *
 * An alias is what the pane was ASKED to run: a `/model` from the header, or the
 * `--model` a start passed. Two things quietly falsify one, and the header reads
 * it as the current model, so neither may be allowed to stand:
 *
 * - an alias the account has no access to is REFUSED in the pane, and the agent
 *   carries on running what it was;
 * - a `/model` the human types in the pane themselves moves the session and tells
 *   this process nothing.
 *
 * `since` is what makes this evidence rather than a coincidence — see
 * `answeredSince`, which is the whole ordering rule.
 */
export function aliasDisproven(entries: Entry[], alias: string, since: number): boolean {
  const model = answeredSince(entries, since)?.message?.model;
  return !!model && !aliasRuns(alias, model);
}

/**
 * The newest request, if it belongs to a turn OPENED after `since` — else null,
 * which proves nothing and leaves a claim standing.
 *
 * The turn and not the request, because a `/model` or `/effort` sent to a busy
 * agent queues behind the whole turn, and every request that turn makes
 * meanwhile is later than the ask and still on the old values. Timing the
 * request dropped every switch made at a working agent while it was queued. A
 * turn opens on any user entry with text, which includes the slash command
 * itself once it runs; tool results carry none and open nothing. An
 * unparseable or absent timestamp proves nothing either.
 */
function answeredSince(entries: Entry[], since: number): Entry | null {
  const request = lastRequest(entries);
  if (!request) return null;
  for (let i = entries.lastIndexOf(request) - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || e.isSidechain || e.isMeta || machineOrigin(e) || e.type !== 'user' || userText(e) === null) continue;
    return Date.parse(e.timestamp ?? '') > since ? request : null;
  }
  return null;
}

/**
 * The entry both readers answer from, so that what they say is of ONE request
 * by construction rather than by two loops agreeing. A filter that changed in
 * one and not the other would pair a model with an older request's effort, and
 * nothing on screen would look wrong.
 */
function lastRequest(entries: Entry[]): Entry | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || e.isSidechain || e.type !== 'assistant') continue;
    if (e.message?.model) return e;
  }
  return null;
}

/**
 * What that same request was asked to think at.
 *
 * Absent is an answer and not a miss, which is why this reads one entry rather
 * than scanning for the newest that has an effort: a `haiku` request records
 * none at all, and scanning on would report the level of the opus request
 * before it beside haiku's name.
 */
export function effortOf(entries: Entry[]): string | null {
  return lastRequest(entries)?.effort ?? null;
}

/**
 * The same evidence rule as `aliasDisproven`, over the level instead of the
 * model — whether a request that ran AFTER `since` ran at something other than
 * `level`, which is the only thing that can answer an ask nothing else observes.
 *
 * A level is falsified by MORE than an alias is, and the extra way is the whole
 * reason this cannot be `aliasDisproven`'s twin: Claude Code CAPS the level at
 * the model's own ceiling and records the capped value, so `max` asked of a
 * model that stops at `high` comes back `high` and the cap is the truth. A model
 * with no level at all records NONE — measured on `claude-haiku-4-5` — and that
 * absence is itself a measurement, not a silence, which is why a missing
 * `effort` disproves here where a missing `model` proves nothing there.
 *
 * `since` carries the same ordering rule (`answeredSince`) and for the same
 * reason: a turn opened before an ask is at the old level by definition.
 */
export function effortDisproven(entries: Entry[], level: string, since: number): boolean {
  const e = answeredSince(entries, since);
  return e !== null && (e.effort ?? null) !== level;
}

/**
 * Context held by the agent's newest request, and the window it is held against.
 *
 * The tokens are exact and need no interpretation: input + cache_read +
 * cache_creation IS what the model was sent, and a compaction shows up for free
 * as the next request measuring less.
 *
 * The WINDOW is the soft part. Nothing records it — a transcript says
 * `claude-opus-5` whether the session runs 200k or 1M — so it is read from the
 * two aliases that may name this agent's model, and widened if any request in
 * this session ever exceeded it. A session that outgrew the assumed window is
 * proof of a larger one.
 *
 * `known` is what the caller knows about THIS pane — the alias it was switched
 * to, else the `--model` we started it with — and the settings file is the
 * fallback for an agent neither is true of, which is one somebody started by
 * hand. A chain rather than the wider of the two: taking the max granted 1M off
 * the cockpit's own default to agents that never carried the flag, and that is
 * the unsafe direction, since a window too wide under-reports how full a
 * session is. Where nothing specific is known the machine default is the only
 * claim there is, and the peak-widening below still rescues a session that
 * outgrows it.
 */
export function contextOf(entries: Entry[], known: string | null): ContextUse | null {
  let last = 0;
  let peak = 0;
  for (const e of entries) {
    // A subagent's requests are its own context, not the parent's.
    if (e.isSidechain || e.type !== 'assistant') continue;
    const u = e.message?.usage;
    if (!u) continue;
    const tokens =
      (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    if (tokens <= 0) continue; // the synthetic usage of a failed request
    last = tokens;
    peak = Math.max(peak, tokens);
  }
  if (last === 0) return null;
  const model = modelOf(entries);
  const base = windowFor(model, known ?? configuredAlias());
  return { tokens: last, window: peak > base ? WINDOW_1M : base };
}

/**
 * The window a session gets, from the alias the settings name and the model the
 * transcript says it is actually running.
 *
 * An alias is a claim about EVERY agent and is true of at most some of them:
 * agents the cockpit starts carry their own `--model`, and a `/model` typed at
 * one agent rewrites the settings file machine-wide. The transcript cannot say
 * `[1m]`, but it does say the family, which is enough to refuse the wider window
 * to a session plainly not on that model — and 200k is the safe refusal, since
 * it over-reports rather than hiding that a session is nearly full.
 *
 * A model we have not read yet leaves the alias to stand alone, which is what
 * this did before there was anything to check it against.
 */
export function windowFor(model: string | null, alias: string | null): number {
  if (alias === null || !alias.includes('[1m]')) return WINDOW;
  return aliasRuns(alias, model) ? WINDOW_1M : WINDOW;
}

/** The newest tool call, as a line you can read at a glance. */
export function activityOf(entries: Entry[], cwd: string): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type !== 'assistant') continue;
    for (const b of [...blocks(e)].reverse()) {
      if (b.type !== 'tool_use' || !b.name) continue;
      return `${b.name.toLowerCase()} ${summarise(b.name, b.input ?? {}, cwd)}`.trim();
    }
  }
  return null;
}

/** The in_progress item of the most recent TodoWrite, when the agent keeps one. */
export function todoOf(entries: Entry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type !== 'assistant') continue;
    for (const b of [...blocks(e)].reverse()) {
      if (b.type !== 'tool_use' || b.name !== 'TodoWrite') continue;
      const todos = b.input?.todos;
      if (!Array.isArray(todos)) return null;
      for (const t of todos as Array<Record<string, unknown>>) {
        if (t.status === 'in_progress') {
          const label = t.activeForm ?? t.content;
          return typeof label === 'string' ? label : null;
        }
      }
      return null;
    }
  }
  return null;
}

/**
 * The API error this agent is stuck on right now, or null.
 *
 * Claude Code records a failed request as an `assistant` entry flagged
 * `isApiErrorMessage`, whose whole text is the message — observed forms include
 * "API Error: Unable to connect to API (ENOTFOUND)", "API Error: Connection
 * closed mid-response", "You've hit your session limit · resets 9:40pm" and
 * "Login expired · Please run /login".
 *
 * Most of those are transient and Claude Code simply retries, so an error is
 * only worth reporting while it is still the LAST substantive entry: any
 * assistant output or human message after it means the agent recovered.
 * Everything Claude Code writes in between — `system` entries, file-history
 * snapshots, last-prompt records — is plumbing and does not clear it.
 *
 * Unlike `goalOf`, this reads no unstable nested shape: a boolean flag and the
 * entry's own text, both of which are already handled elsewhere in this file.
 */
export function errorOf(entries: Entry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || e.isSidechain) continue;
    if (e.type === 'assistant') {
      return e.isApiErrorMessage ? entryText(e).trim() || 'API error' : null;
    }
    // A real message from the human means they have already seen and moved past
    // it. Claude Code's own generated `user` entries have not.
    if (e.type === 'user' && !e.isMeta && !machineOrigin(e)) return null;
  }
  return null;
}

/**
 * The error as it should be read: a transport failure through a proxy on THIS
 * machine is the proxy failing, and Claude Code's text does not say so — a
 * `ZlibError` names the local URL without calling it a proxy, and
 * `ECONNREFUSED` names nothing at all, which sends people to Anthropic's status
 * page for an outage that is a process on their own machine.
 *
 * Loopback only: a remote base URL may be a gateway somebody else runs, and
 * naming it adds nothing the error does not already imply.
 */
export function viaProxy(error: string | null, baseUrl: string | null): string | null {
  if (error === null || baseUrl === null || !transportError(error)) return error;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return error;
  }
  const name = url.hostname.replace(/^\[|\]$/g, '');
  if (!(name === 'localhost' || name === '::1' || name.startsWith('127.'))) return error;
  return `${error} — the local proxy at ${url.host} (ANTHROPIC_BASE_URL) failed, not Anthropic`;
}

/** Aliases `/goal` accepts for removing the goal. */
const GOAL_CLEAR = /^(clear|stop|off|reset|none|cancel)$/i;

const STDOUT_RE = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/;

/**
 * A bash-mode run (`! cmd`) is two `user` entries: the command, then what it
 * printed. Typed as `! cmd` the command keeps a leading space; queued while the
 * agent worked it has none — both measured, hence the trim at the use site.
 */
const BASH_INPUT_RE = /^<bash-input>([\s\S]*)<\/bash-input>$/;
const BASH_STDOUT_RE = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/;
const BASH_STDERR_RE = /<bash-stderr>([\s\S]*?)<\/bash-stderr>/;

/**
 * An entry's text, wherever it lives. `user` entries keep it under
 * `message.content`; `system` entries — how /usage and other local commands are
 * recorded — put it at the top level instead. Reading only one of the two makes
 * whole commands disappear from the feed.
 */
function entryText(e: Entry): string {
  if (typeof e.content === 'string') return e.content;
  const c = e.message?.content;
  if (typeof c === 'string') return c;
  return blocks(e).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n');
}

/** A bash-mode stream as printed. PowerShell writes `\r\n`, measured. */
function clean(text: string | undefined): string {
  return (text ?? '').replace(/\r\n/g, '\n').trimEnd();
}

/** Unwraps `<local-command-stdout>…</local-command-stdout>` when present. */
function stripStdout(text: string): string {
  return (STDOUT_RE.exec(text.trim())?.[1] ?? text).trim();
}

/**
 * The active goal, or null. Read from the `goal_status` attachment Claude Code
 * writes after each evaluation:
 *
 *   {"type":"attachment","attachment":{"type":"goal_status","met":false,
 *     "condition":"…"}}
 *
 * That shape is INTERNAL to Claude Code and documented as unstable across
 * releases, so every field is checked before use and anything unexpected reads
 * as "no goal" rather than throwing. `/clear` starts a new transcript, which
 * drops the goal for free; `/goal clear` is caught by the command scan below.
 */
export function goalOf(entries: Entry[]): Goal | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e) continue;

    const a = e.attachment;
    if (a && typeof a === 'object' && !Array.isArray(a)) {
      const rec = a as Record<string, unknown>;
      if (rec.type === 'goal_status' && typeof rec.condition === 'string') {
        return { condition: rec.condition, met: rec.met === true };
      }
    }

    // A goal removed mid-session leaves the last goal_status behind it, so the
    // command itself has to win when it is more recent.
    if (e.type === 'user') {
      const cmd = commandOf(e);
      if (cmd?.name === '/clear') return null;
      if (cmd?.name === '/goal' && GOAL_CLEAR.test(cmd.args.trim())) return null;
    }
  }
  return null;
}

/**
 * What the agent was last set going on — the argument of the newest `/feature`
 * or `/investigate`, and which of the two it was.
 *
 * One slot for both, because they are alternatives: an `/investigate` says the
 * session is now for reading and talking, which a standing `/feature` would
 * contradict, and vice versa. So the later command wins outright.
 *
 * Unlike a goal there is nothing to read for completion: both end in prose and
 * leave no machine-readable trace, so this stands until the other replaces it
 * or `/clear` starts a session without one. It says what the session was set
 * to do, NOT that the doing is still going on — the todo line below it is what
 * moves. An argument-less command reads as no assignment rather than as an
 * empty one.
 */
export function assignmentOf(entries: Entry[]): Assignment | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || e.type !== 'user') continue;
    const cmd = commandOf(e);
    if (cmd?.name === '/clear') return null;
    if (cmd?.name === '/feature' || cmd?.name === '/investigate') {
      const text = cmd.args.trim();
      return text ? { kind: cmd.name === '/feature' ? 'feature' : 'investigate', text, at: i } : null;
    }
  }
  return null;
}

/**
 * Slash commands arrive as user entries wrapping XML-ish tags rather than as
 * plain prose. Rendering that raw would show `<command-name>` to the human.
 */
export function commandOf(e: Entry): { name: string; args: string } | null {
  const text = entryText(e);
  if (!text.includes('<command-name>')) return null;

  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim();
  if (!name) return null;
  const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1]?.trim() ?? '';
  return { name: name.startsWith('/') ? name : `/${name}`, args };
}

/** The file a tool call's primary argument names, as the agent gave it. */
function fileArg(input: Record<string, unknown>): string | null {
  return str(input.file_path) ?? str(input.notebook_path);
}

/**
 * The file a tool call's summary names, relative to the cwd — the fact `summary`
 * loses by being a string, and what the browser needs to offer a link.
 *
 * Null for anything outside the cwd, so no link is offered that the file route
 * would then refuse. `isAbsolute` is the Windows case: `relative` across drives
 * answers with an absolute path rather than a `..` walk.
 */
function openablePath(input: Record<string, unknown>, cwd: string): string | null {
  const path = fileArg(input);
  if (!path) return null;
  const rel = relative(cwd, path).split(sep).join('/');
  return !rel || rel.startsWith('../') || rel === '..' || isAbsolute(rel) ? null : rel;
}

/** The primary argument of a tool call, shortened for a one-line row. */
function summarise(name: string, input: Record<string, unknown>, cwd: string): string {
  const pick = (k: string): string | null => (typeof input[k] === 'string' ? (input[k] as string) : null);

  // Displayed for every path, including one outside the cwd — which `../..` says
  // plainly, and which `openablePath` above declines to make a link of.
  const path = fileArg(input);
  if (path) return relative(cwd, path).split(sep).join('/') || basename(path);

  const direct =
    pick('command') ?? pick('pattern') ?? pick('url') ?? pick('query') ?? pick('description');
  if (direct) return clip(direct, 80);

  if (name === 'TodoWrite') return 'todos';
  const first = Object.values(input).find((v) => typeof v === 'string');
  return typeof first === 'string' ? clip(first, 80) : '';
}

function clip(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
}

/**
 * What the model accepts, and so all a tool result can hold — and all the image
 * route will serve, since it decides the content type from this field.
 */
const FEED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The result's images, in order; `n` is a position in this list. */
function resultImages(content: unknown): Block[] {
  if (!Array.isArray(content)) return [];
  return (content as Block[]).filter((b) =>
    b.type === 'image'
    && b.source?.type === 'base64'
    && typeof b.source.data === 'string'
    && FEED_IMAGE_TYPES.has(b.source.media_type ?? ''));
}

/** `Read`'s own record of the size it returned; null for any other tool. */
function imageSize(e: Entry): { width: number; height: number } | null {
  const r = e.toolUseResult as { type?: unknown; file?: { dimensions?: Record<string, unknown> } } | null;
  const d = r && typeof r === 'object' && r.type === 'image' ? r.file?.dimensions : undefined;
  const width = d?.displayWidth;
  const height = d?.displayHeight;
  return typeof width === 'number' && typeof height === 'number' ? { width, height } : null;
}

/** The `n`th image of one tool result, decoded — what the image route serves. */
export function imageOf(
  entries: Entry[],
  toolUseId: string,
  n: number,
): { mediaType: string; data: Buffer } | null {
  for (const e of entries) {
    if (e.type !== 'user') continue;
    for (const b of blocks(e)) {
      if (b.type !== 'tool_result' || b.tool_use_id !== toolUseId) continue;
      const img = resultImages(b.content)[n];
      return img?.source?.data && img.source.media_type
        ? { mediaType: img.source.media_type, data: Buffer.from(img.source.data, 'base64') }
        : null;
    }
  }
  return null;
}

function resultText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = (content as Block[])
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('\n');
    return text.trim() ? text : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

/**
 * Split into turns and project to renderable entries. A turn runs from one real
 * user message to the next — tool results are not turn boundaries even though
 * they arrive as `user` entries.
 */
export function feedTurns(
  entries: Entry[],
  cwd: string,
  /**
   * Whether these entries came from a SUBAGENT's own transcript. Every entry in
   * one is `isSidechain: true`, and no parent transcript contains a single
   * sidechain entry — so skipping them unconditionally, as this did, made every
   * subagent read as empty (136 entries in, 0 turns out). The flag is kept
   * rather than deleted because the skip is what stops subagent content leaking
   * into a parent's feed if Claude Code ever inlines it again.
   */
  opts: { sidechain?: boolean } = {},
): FeedTurn[] {
  // Results are resolved up front so a tool row can render its own outcome.
  const results: Results = new Map();
  for (const e of entries) {
    if (e.type !== 'user') continue;
    for (const b of blocks(e)) {
      if (b.type === 'tool_result' && b.tool_use_id) {
        const id = b.tool_use_id;
        const found = resultImages(b.content);
        // `Read` records one size for its one image; a result of several has
        // no size per image to give, so none of them gets one.
        const size = found.length === 1 ? imageSize(e) : null;
        results.set(id, {
          text: resultText(b.content),
          ok: !b.is_error,
          images: found.map((img, n) => ({
            toolUseId: id,
            n,
            mediaType: img.source?.media_type ?? '',
            width: size?.width ?? null,
            height: size?.height ?? null,
          })),
        });
      }
    }
  }

  const agentMeta = subagentMeta(entries);
  const turns: FeedTurn[] = [];
  let current: FeedTurn | null = null;
  /** The bash-mode run still waiting for its output entry. */
  let running: Extract<FeedEntry, { kind: 'shell' }> | null = null;
  const open = (startedAt: string | null): FeedTurn => {
    const t: FeedTurn = { index: turns.length, startedAt, entries: [] };
    turns.push(t);
    current = t;
    return t;
  };

  for (const e of entries) {
    if (e.isSidechain && !opts.sidechain) continue;

    // Some slash commands (/usage among them) are recorded as `system` with
    // subtype `local_command` rather than as `user`. They are not conversational
    // turns, so they attach to the turn in progress instead of starting one.
    if (e.type === 'system') {
      if (e.subtype !== 'local_command') continue;
      const turn = current ?? open(e.timestamp ?? null);
      const cmd = commandOf(e);
      if (cmd) {
        turn.entries.push({ kind: 'command', name: cmd.name, args: cmd.args });
      } else {
        const body = stripStdout(entryText(e));
        if (body) turn.entries.push({ kind: 'system', text: body });
      }
      continue;
    }

    if (e.type === 'user') {
      // A slash command is a turn boundary like any other user message, but it
      // renders as a command chip rather than as its raw XML wrapper.
      const cmd = commandOf(e);
      if (cmd) {
        open(e.timestamp ?? null).entries.push({ kind: 'command', name: cmd.name, args: cmd.args });
        continue;
      }
      const text = userText(e);
      if (text === null) continue;

      // A bash-mode run is something the human did, so its command opens a
      // turn and its output joins it — rendered raw, one run read as two turns
      // of XML. Settled before the meta check, which neither entry needs.
      const input = BASH_INPUT_RE.exec(text.trim());
      if (input) {
        running = { kind: 'shell', command: input[1].trim(), output: null };
        open(e.timestamp ?? null).entries.push(running);
        continue;
      }
      if (text.trimStart().startsWith('<bash-stdout>')) {
        const stdout = clean(BASH_STDOUT_RE.exec(text)?.[1]);
        const stderr = clean(BASH_STDERR_RE.exec(text)?.[1]);
        if (running) {
          running.output = { stdout, stderr };
          running = null;
        } else {
          const body = [stdout, stderr].filter(Boolean).join('\n');
          if (body) (current ?? open(e.timestamp ?? null)).entries.push({ kind: 'system', text: body });
        }
        continue;
      }

      // Claude Code writes its own plumbing as `user` entries too — the /clear
      // caveat, goal Stop-hook notices, command stdout, a background task's
      // notice, a subagent's hand-back. Rendering those as things the human
      // said is wrong, and none of them starts a turn.
      const stdout = STDOUT_RE.exec(text.trim());
      if (e.isMeta || machineOrigin(e) || stdout) {
        const body = (stdout?.[1] ?? text).trim();
        const turn = current ?? open(e.timestamp ?? null);
        if (body) turn.entries.push({ kind: 'system', text: body });
        continue;
      }

      open(e.timestamp ?? null).entries.push({ kind: 'user', text });
      continue;
    }
    if (e.type !== 'assistant') continue;

    const turn = current ?? open(e.timestamp ?? null);

    // A failed request replaces the whole response, so it is the entry rather
    // than a block within one. Rendering it as prose would make an outage read
    // as something the agent said.
    if (e.isApiErrorMessage) {
      const text = entryText(e).trim();
      if (text) turn.entries.push({ kind: 'error', text });
      continue;
    }

    for (const b of blocks(e)) {
      if (b.type === 'text' && b.text?.trim()) {
        turn.entries.push({ kind: 'text', text: b.text });
      } else if (b.type === 'thinking' && b.thinking?.trim()) {
        turn.entries.push({ kind: 'thinking', text: b.thinking });
      } else if (b.type === 'tool_use' && b.name) {
        turn.entries.push(toolEntry(b, results, agentMeta, cwd));
      }
    }
  }

  return turns;
}

/**
 * A subagent call renders from the parent's own result metadata — agent type,
 * duration, tool count — so the collapsed row costs no extra file read. The
 * subagent transcript runs to hundreds of kilobytes and is only opened when
 * the row is expanded.
 */
type Results = Map<string, { text: string | null; ok: boolean; images: FeedImage[] }>;

function toolEntry(
  b: Block,
  results: Results,
  agentMeta: SubagentMeta,
  cwd: string,
): FeedEntry {
  const input = b.input ?? {};
  const outcome = b.id ? results.get(b.id) : undefined;

  if (b.name === 'Agent' || b.name === 'Task') {
    const meta = b.id ? agentMeta.get(b.id) : undefined;
    return {
      kind: 'agent',
      agentType: meta?.agentType ?? str(input.subagent_type) ?? 'agent',
      description: str(input.description) ?? clip(str(input.prompt) ?? '', 60),
      durationMs: meta?.durationMs ?? null,
      toolUseCount: meta?.toolUseCount ?? null,
      agentId: meta?.agentId ?? null,
    };
  }

  return {
    kind: 'tool',
    name: b.name ?? 'tool',
    summary: summarise(b.name ?? '', input, cwd),
    detail: outcome?.text ?? null,
    ok: outcome ? outcome.ok : null,
    sql: sqlOf(b.name ?? '', input),
    path: openablePath(input, cwd),
    images: outcome?.images ?? [],
  };
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/**
 * Subagent metrics live on the PARENT's tool result, keyed by tool_use id.
 * Collected separately so `feedTurns` stays a pure projection of content blocks.
 */
interface SubagentOutcome {
  agentId: string | null;
  agentType: string | null;
  durationMs: number | null;
  toolUseCount: number | null;
  /** What the subagent returned — the tool_result body of the same entry. */
  output: string | null;
}

type SubagentMeta = Map<string, SubagentOutcome>;

const AGENT_FILE = /^agent-(.+)\.jsonl$/;

/**
 * Every subagent of one agent, newest work last.
 *
 * Listed from the subagents DIRECTORY, not from the parent's tool calls. The
 * parent records a subagent only when it finishes — `toolUseResult` carries the
 * agentId, duration and tool count — so a list built from tool results is
 * structurally blind to the one subagent you actually want to watch. The
 * directory has a file from the moment a subagent starts: of 22 files on this
 * machine, two have no completion record in the parent at all, one of them 110
 * entries long, which is only possible because the file is appended as it runs.
 *
 * Status is derived, never reported. `finished` is the only verified state.
 * The rest read the PARENT's Herdr status, because a subagent has no pane and
 * its permission prompts are answered on the parent's.
 */
export function subagentRows(
  parentEntries: Entry[],
  transcriptPath: string,
  cwd: string,
  parentStatus: AgentStatus,
  cache: Transcripts,
): SubagentRow[] {
  const dir = subagentDirFor(transcriptPath);
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return []; // no subagents have run, which is the common case
  }

  // Keyed by agentId rather than by tool_use id: the directory is the index
  // here, and the parent's record is what we enrich it with.
  const finished = new Map<string, SubagentOutcome>();
  for (const m of subagentMeta(parentEntries).values()) {
    if (m.agentId) finished.set(m.agentId, m);
  }

  const rows: SubagentRow[] = [];
  for (const file of files) {
    const agentId = AGENT_FILE.exec(file)?.[1];
    if (!agentId) continue;

    // Incrementally tailed, so listing costs one full parse per subagent and
    // then only its appended tail — the transcripts run to hundreds of KB.
    const entries = cache.entries(join(dir, file));
    if (entries.length === 0) continue;

    const done = finished.get(agentId);
    const startedAt = entries[0]?.timestamp ?? null;
    const updatedAt = entries[entries.length - 1]?.timestamp ?? null;

    rows.push({
      agentId,
      agentType: attributionOf(entries) ?? done?.agentType ?? 'agent',
      description: clip(promptOf(entries) ?? '', 80),
      status: done
        ? 'finished'
        : parentStatus === 'blocked' ? 'waiting'
        : parentStatus === 'working' ? 'running'
        : 'stopped',
      activity: activityOf(entries, cwd),
      output: done?.output ?? null,
      durationMs: done?.durationMs ?? elapsed(startedAt, updatedAt),
      toolUseCount: countToolUses(entries),
      startedAt,
      updatedAt,
    });
  }

  // The order they were spawned, which is the order they are talked about.
  return rows.sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
}

/** The subagent's own name for itself, written on its assistant entries. */
function attributionOf(entries: Entry[]): string | null {
  for (const e of entries) {
    if (typeof e.attributionAgent === 'string' && e.attributionAgent) return e.attributionAgent;
  }
  return null;
}

/** The prompt it was handed: its first entry, which is always the request. */
function promptOf(entries: Entry[]): string | null {
  for (const e of entries) {
    if (e.type === 'user') return userText(e);
  }
  return null;
}

function countToolUses(entries: Entry[]): number {
  let n = 0;
  for (const e of entries) {
    if (e.type !== 'assistant') continue;
    for (const b of blocks(e)) if (b.type === 'tool_use') n++;
  }
  return n;
}

function elapsed(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export function subagentMeta(entries: Entry[]): SubagentMeta {
  const out: SubagentMeta = new Map();
  for (const e of entries) {
    const r = e.toolUseResult;
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const rec = r as Record<string, unknown>;
    if (typeof rec.agentId !== 'string') continue;
    for (const b of blocks(e)) {
      if (b.type === 'tool_result' && b.tool_use_id) {
        out.set(b.tool_use_id, {
          agentId: rec.agentId,
          agentType: str(rec.agentType),
          durationMs: typeof rec.totalDurationMs === 'number' ? rec.totalDurationMs : null,
          toolUseCount: typeof rec.totalToolUseCount === 'number' ? rec.totalToolUseCount : null,
          output: resultText(b.content),
        });
      }
    }
  }
  return out;
}
