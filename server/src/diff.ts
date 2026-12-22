import { execFile } from 'node:child_process';
import { readFileSync, existsSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, extname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentDiff, DiffFile, DiffHunk, DiffLine, FileCandidates, FileContent,
} from '@harness/shared';
import type { Entry } from './transcript.js';

/** 2 MB. Past this we report the file rather than diffing it. */
const MAX_DIFF_BYTES = 2 * 1024 * 1024;

const LANGUAGES: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript',
  '.mjs': 'javascript', '.cjs': 'javascript', '.java': 'java', '.kt': 'kotlin',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust', '.cs': 'csharp',
  '.sql': 'sql', '.sh': 'bash', '.zsh': 'bash', '.json': 'json', '.yml': 'yaml',
  '.yaml': 'yaml', '.xml': 'xml', '.html': 'xml', '.css': 'css', '.scss': 'scss',
  '.md': 'markdown', '.properties': 'properties', '.gradle': 'gradle', '.toml': 'ini',
};

interface Recorded {
  /** This agent's own hunks, in the order it made them. */
  hunks: DiffHunk[];
  created: boolean;
  order: number;
}

/**
 * One agent's changelist: the hunks THIS agent wrote, and nothing else.
 *
 * Built from the `structuredPatch` each Edit records, not by diffing against
 * the file on disk. That distinction is the whole point when several agents
 * share a checkout. Diffing against disk attributes every other agent's work to
 * whoever happened to create the file — measured here, one agent claimed
 * `create +349 −0` on a 349-line file while a second claimed `+105 −14` of the
 * same lines, so the same additions appeared in two changelists at once.
 *
 * The consequence to understand: these hunks describe what the agent DID, not
 * what the file looks like now. A hunk another agent has since overwritten is
 * still reported, flagged `stale` — losing it would hide the fact that the work
 * was clobbered.
 *
 * Line numbers are as-of-that-edit. Later edits by anyone shift them, and they
 * are not recomputed; treat them as provenance, not as coordinates.
 *
 * Known blind spot: a file written by a Bash command records no tool result and
 * is therefore invisible here. So is a write made by a subagent, whose calls go
 * to its own transcript rather than this one.
 */
export function buildAgentDiff(entries: Entry[], projectRoot: string): AgentDiff {
  const byPath = new Map<string, Recorded>();
  let order = 0;

  for (const msg of entries) {
    if (msg.type !== 'user') continue;
    // toolUseResult is sometimes a bare string and sometimes an array; only the
    // object form records a file write.
    const raw = msg.toolUseResult;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const result = raw as { filePath?: unknown; type?: unknown; content?: unknown; structuredPatch?: unknown };
    if (typeof result.filePath !== 'string') continue;

    let rec = byPath.get(result.filePath);
    if (!rec) {
      rec = { hunks: [], created: false, order: order++ };
      byPath.set(result.filePath, rec);
    }

    if (result.type === 'create') {
      // A create records no patch, only the content it wrote.
      rec.created = true;
      rec.hunks.push(...wholeFileHunk(typeof result.content === 'string' ? result.content : ''));
      continue;
    }
    rec.hunks.push(...normaliseHunks(result.structuredPatch));
  }

  const files: DiffFile[] = [];
  for (const [path, rec] of [...byPath].sort((a, b) => a[1].order - b[1].order)) {
    files.push(fileFor(path, rec, projectRoot));
  }
  return { files };
}

function fileFor(path: string, rec: Recorded, projectRoot: string): DiffFile {
  const relPath = relative(projectRoot, path).split(sep).join('/') || path;
  const language = LANGUAGES[extname(path).toLowerCase()] ?? null;

  let additions = 0;
  let deletions = 0;
  for (const h of rec.hunks) {
    for (const l of h.lines) {
      if (l.kind === 'add') additions += 1;
      else if (l.kind === 'del') deletions += 1;
    }
  }

  const base: DiffFile = {
    path, relPath,
    kind: rec.created ? 'create' : 'update',
    language, additions, deletions, hunks: rec.hunks,
  };

  // The current file is read only to decide staleness. The hunks themselves no
  // longer depend on it, so an unreadable file still yields a full changelist.
  if (!existsSync(path)) {
    return {
      ...base,
      kind: 'missing',
      hunks: rec.hunks.map((h) => ({ ...h, stale: true })),
      note: 'This file is no longer on disk.',
    };
  }

  let size = 0;
  try { size = statSync(path).size; } catch { /* fall through */ }
  if (size > MAX_DIFF_BYTES) {
    return { ...base, note: `File is ${(size / 1024 / 1024).toFixed(1)} MB — not checked against disk.` };
  }

  let current: string;
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    return { ...base, note: 'File could not be read as UTF-8 (binary?).' };
  }

  return { ...base, hunks: rec.hunks.map((h) => ({ ...h, stale: isStale(h, current) })) };
}

/**
 * Whether the file has moved on from what this hunk did. A substring test, not
 * a rebase: it answers "is my change still there?", which is what a reviewer
 * needs to know when two agents edit one file.
 */
function isStale(hunk: DiffHunk, current: string): boolean {
  // The whole-file hunk of a create is exempt. Any later edit by anyone makes
  // the original content no longer match, so testing it would flag every
  // created file as stale the moment it was touched — true, and useless.
  if (hunk.oldStart === 0 && hunk.oldLines === 0) return false;

  const added = runsOf(hunk, 'add');
  if (added.length > 0) return added.some((run) => !current.includes(run));

  // A pure deletion is stale if the lines it removed are back.
  const removed = runsOf(hunk, 'del');
  if (removed.length > 0) return removed.some((run) => current.includes(run));

  return false;
}

/**
 * Consecutive runs of one line kind, each joined. A single hunk often adds in
 * two or three places separated by context; testing all of its added lines as
 * one contiguous block would never match and would flag almost everything.
 */
function runsOf(hunk: DiffHunk, kind: 'add' | 'del'): string[] {
  const out: string[] = [];
  let run: string[] = [];
  for (const line of hunk.lines) {
    if (line.kind === kind) {
      run.push(line.text);
    } else if (run.length > 0) {
      out.push(run.join('\n'));
      run = [];
    }
  }
  if (run.length > 0) out.push(run.join('\n'));
  return out;
}

/** A created file has no patch — its content is the addition. */
function wholeFileHunk(content: string): DiffHunk[] {
  if (!content) return [];
  const rows = content.split('\n');
  if (rows[rows.length - 1] === '') rows.pop();
  return [{
    oldStart: 0, oldLines: 0, newStart: 1, newLines: rows.length,
    lines: rows.map((text, i) => ({ kind: 'add' as const, text, newLine: i + 1 })),
  }];
}

/** Claude Code's recorded patch, validated into our own shape. */
function normaliseHunks(raw: unknown): DiffHunk[] {
  if (!Array.isArray(raw)) return [];
  const out: DiffHunk[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const h = entry as Record<string, unknown>;
    if (!Array.isArray(h.lines)) continue;

    let oldLine = int(h.oldStart, 1);
    let newLine = int(h.newStart, 1);
    const lines: DiffLine[] = [];
    for (const row of h.lines) {
      if (typeof row !== 'string') continue;
      const text = row.slice(1);
      switch (row[0]) {
        case '+': lines.push({ kind: 'add', text, newLine: newLine++ }); break;
        case '-': lines.push({ kind: 'del', text, oldLine: oldLine++ }); break;
        // "\ No newline at end of file" — carry it as context so it renders.
        case '\\': lines.push({ kind: 'context', text: row }); break;
        default: lines.push({ kind: 'context', text, oldLine: oldLine++, newLine: newLine++ });
      }
    }
    out.push({
      oldStart: int(h.oldStart, 1), oldLines: int(h.oldLines, 0),
      newStart: int(h.newStart, 1), newLines: int(h.newLines, 0),
      lines,
    });
  }
  return out;
}

function int(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Just the paths an agent wrote — no file reads, no diffing. The board needs
 * this for every live agent on every refresh, so it must stay cheap.
 */
export function touchedPaths(entries: Entry[]): string[] {
  const paths = new Set<string>();
  for (const msg of entries) {
    if (msg.type !== 'user') continue;
    const raw = msg.toolUseResult;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const p = (raw as { filePath?: unknown }).filePath;
    if (typeof p === 'string') paths.add(p);
  }
  return [...paths];
}

/**
 * Whether `path` is `root` or something under it. Both must ALREADY be
 * realpath'd — resolving symlinks is the caller's job, which is what leaves this
 * a pure function over two strings.
 *
 * The separator carries the whole check, and leaving it out is the same mistake
 * `origin.ts` guards against with hostnames: `/repo/harness-secrets` starts with
 * `/repo/harness` and is a different tree.
 */
export function within(root: string, path: string): boolean {
  if (!root || !path) return false;
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * A file this agent may be asked about, as it is on disk now — what the diff
 * view's copy button hands you and what the file panel reads.
 *
 * TWO WAYS IN, and the union is deliberate. A path the agent WROTE is admitted
 * wherever it lives, because an agent in a checkout editing `~/.claude/...` is
 * ordinary here and the diff lists it; anything else must resolve inside the
 * agent's own cwd. Between them they are the only thing standing between a
 * browser with no auth and every file on the machine, so: `resolve` first, which
 * flattens `..` before anything looks at the path, then `realpathSync` on the
 * FILE rather than its directory, so a symlink under the checkout pointing out
 * of it is refused rather than followed.
 *
 * Case is not folded. macOS realpath does not canonicalise it, so a
 * differently-cased path fails containment and reads as "outside" — the wrong
 * answer in the safe direction, and lowercasing to fix it would loosen the check
 * on every case-sensitive filesystem.
 *
 * A RELATIVE reference that names nothing is searched for, because agents name
 * files by their tail: measured, 146 of 293 links drawn in three repos' prose
 * resolved to nothing under the cwd, mostly bare `index.ts` meaning
 * `server/src/index.ts`. The agent's own writes are tried first, then the
 * checkout's files as git lists them; several matches come back as candidates
 * rather than a guess. This adds no third way in — every candidate passes the
 * same `refusal` a direct read does.
 */
export async function readAgentFile(
  cwd: string, requested: string, touched: string[],
): Promise<FileContent | FileCandidates> {
  const path = await resolveAgentFile(cwd, requested, touched);
  if (typeof path !== 'string') return path;
  const ext = extname(path).toLowerCase();
  const image = IMAGE_TYPES[ext] ?? null;
  if (image === null && UNDRAWABLE_IMAGES.has(ext)) {
    throw new Error(`a ${ext.slice(1)} image is not one a browser can show`);
  }
  return {
    path,
    relPath: relOf(cwd, path),
    language: image ? null : LANGUAGES[ext] ?? null,
    // The bytes come from `readAgentImage`, through the same check as this.
    content: image ? '' : readCapped(path),
    image,
  };
}

/**
 * Image files the browser draws, by extension — the content type the raw route
 * serves them under, and so the only types it ever serves.
 */
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

/** Images read as UTF-8 come back as replacement characters; these get a note instead. */
const UNDRAWABLE_IMAGES = new Set(['.tif', '.tiff', '.heic', '.heif', '.psd', '.raw']);

/**
 * An image's bytes, for the panel's `<img>`. Through `resolveAgentFile` like
 * every read, and only for the types above — the content type is OURS, from
 * the extension, never sniffed from the file.
 */
export async function readAgentImage(
  cwd: string, requested: string, touched: string[],
): Promise<{ type: string; data: Buffer }> {
  const path = await agentFilePath(cwd, requested, touched);
  const type = IMAGE_TYPES[extname(path).toLowerCase()];
  if (!type) throw new Error('that file is not an image');
  capped(path);
  return { type, data: readFileSync(path) };
}

/**
 * The one file a reference names, for a caller that cannot offer a choice — the
 * raw image route, and revealing it in the file manager, which discloses where a
 * file is just as a read discloses what is in it.
 */
export async function agentFilePath(
  cwd: string, requested: string, touched: string[],
): Promise<string> {
  const path = await resolveAgentFile(cwd, requested, touched);
  if (typeof path !== 'string') throw new Error('that reference names several files — open it to choose one');
  return path;
}

/** The one resolution and containment check every read of an agent's file goes through. */
async function resolveAgentFile(
  cwd: string, requested: string, touched: string[],
): Promise<string | FileCandidates> {
  if (!requested || requested.includes('\0')) throw new Error('no path given');
  // One spelling: Claude Code records the odd `C:/…` beside `C:\…`, and a raw
  // comparison refused the agent's own write outside its cwd as "outside".
  const admitted = new Set(touched.map((t) => resolve(cwd, t)));
  let path = resolve(cwd, requested);

  if (!existsSync(path) && !isAbsolute(requested)) {
    // Filtered BEFORE the fallback is decided: an admitted path skips the
    // realpath that would notice it is gone, so a write since deleted would
    // otherwise stop git being asked and shadow the live match.
    const live = (ps: string[]): string[] =>
      ps.filter((p) => existsSync(p) && !refusal(cwd, p, admitted));
    let found = live(endingIn(requested, [...admitted]));
    if (!found.length) {
      found = live(endingIn(requested, await listed(cwd)).map((p) => resolve(cwd, p)));
    }
    if (found.length > 1) return { candidates: found.map((p) => relOf(cwd, p)) };
    if (found.length === 1) path = found[0]!;
  }

  const why = refusal(cwd, path, admitted);
  if (why) throw new Error(why);
  return path;
}

/** Why `path` may not be served, or null if it may — the one containment check. */
function refusal(cwd: string, path: string, admitted: ReadonlySet<string>): string | null {
  if (admitted.has(path)) return null;
  try {
    return within(realpathSync(cwd), realpathSync(path))
      ? null
      : "that path is outside this agent's directory";
  } catch {
    return 'this file is not on disk';
  }
}

function relOf(cwd: string, path: string): string {
  return relative(cwd, path).split(sep).join('/') || basename(path);
}

/**
 * The paths whose trailing WHOLE segments are `ref`'s — never a substring:
 * `ex.ts` must not find `index.ts`, nor `erver/src/x.ts` find `server/src/x.ts`.
 * Splits on both separators, since touched paths are `C:\…` while refs and
 * git's output use `/`. Case is not folded, for `readAgentFile`'s reason.
 */
export function endingIn(ref: string, paths: string[]): string[] {
  const want = ref.split(/[\\/]/).filter((s) => s && s !== '.');
  if (!want.length) return [];
  return paths.filter((p) => {
    const tail = p.split(/[\\/]/).slice(-want.length);
    return tail.length === want.length && want.every((s, i) => s === tail[i]);
  });
}

const execFileAsync = promisify(execFile);

/**
 * The checkout's files under `cwd`, relative to it — tracked plus untracked
 * but not ignored, so `node_modules` stays out. Async for `account.ts`'s
 * reason: a slow repo must not stall the heartbeat. `-z` because `quotePath`
 * C-quotes non-ASCII names otherwise. A cwd that is not a repo, a git that is
 * not on PATH and a timeout all answer empty, which is "no match".
 */
async function listed(cwd: string): Promise<string[]> {
  try {
    // `-C`, never the `cwd` option: on Windows a child's executable is looked
    // for in its cwd before PATH, so a `git.exe` committed to the checkout would
    // run as this server the first time someone clicked a reference.
    const { stdout } = await execFileAsync(
      'git', ['-C', cwd, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { timeout: 3_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
    );
    return stdout.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Same ceiling as the staleness read — anything past it is not something a
 * browser should be asked to hold. A binary file comes back as replacement
 * characters rather than throwing, which is what `utf8` does and is no worse
 * than it has ever been here.
 */
function readCapped(path: string): string {
  capped(path);
  return readFileSync(path, 'utf8');
}

/** Throws the reader-facing reason a file may not be read; returns if it may. */
function capped(path: string): void {
  if (!existsSync(path)) throw new Error('this file is no longer on disk');
  const stat = statSync(path);
  // Without this a directory reaches `readFileSync` and comes back as a raw
  // EISDIR, which is the browser's error message too.
  if (!stat.isFile()) throw new Error('that path is not a file');
  const size = stat.size;
  if (size > MAX_DIFF_BYTES) {
    throw new Error(`file is ${(size / 1024 / 1024).toFixed(1)} MB — too large to read`);
  }
}
