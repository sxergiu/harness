import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  AGENT_SHADES, BIND_HOST, DEFAULT_PORT, DEV_PAGE_PORT, EFFORTS, MODELS, WS_PATH, bashMode,
  type AccountView, type AgentDiff, type AgentShade, type AsideView, type BlockedView,
  type FeedEntry, type FeedPage, type FileCandidates, type FileContent, type ForksView, type HerdrRuleState,
  type PermissionsState,
  type ServerEvent, type SettingsView, type ShellTail, type SubagentsView, type SummaryView, type UpdateView,
  type UsageView,
} from '@harness/shared';
import { Account } from './account.js';
import { ASIDE_FORK, Aside, RUN_FORK } from './aside.js';
import { Board } from './board.js';
import { autoAcceptEnabled, setAutoAccept } from './chrome.js';
import {
  acceptBypassWarning, claudeFiles, configuredAlias, configuredEffort, directoriesState,
  grantPermissions, hold, installClaudeFiles, mayTrust, permissionsState, pinnedAlias,
  setDirectory, setPinnedAlias, settleSettings, trustFolder, type PermissionsOutcome,
} from './claudeFiles.js';
import { agentFilePath, buildAgentDiff, readAgentFile, readAgentImage, touchedPaths } from './diff.js';
import { Herdr, shellTail } from './herdr.js';
import { herdrRuleState, installHerdrRule, type HerdrRuleOutcome } from './herdrRules.js';
import { History } from './history.js';
import { log, logError, logStart } from './log.js';
import {
  HEALTH_PATH, claim, openBrowser, pageOf, release, reveal, running, shouldOpen, urlFor, type Health,
} from './instance.js';
import { admits } from './origin.js';
import { cancelPick, pickDir, picking } from './picker.js';
import { PrefsStore } from './prefs.js';
import { Projects, type Checkout } from './projects.js';
import { Shades } from './shades.js';
import {
  modelDefault, resumeArgs, rulesAreDefault, rulesText, setModelDefault, setRules, startArgs,
} from './rules.js';
import { Ping } from './ping.js';
import { PASTE_MAX_BYTES, PASTE_TYPES, savePaste } from './pastes.js';
import { Archive } from './archive.js';
import { Summaries } from './summary.js';
import { Transcripts, feedTurns, imageOf, subagentPathFor, subagentRows } from './transcript.js';
import { checkDue, checkForUpdate, install, isNewer, lastCheck, latestVersion, updatable } from './update.js';
import { Usage } from './usage.js';

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

/**
 * Parsed before anything is constructed, because `stop`, `init` and `--version`
 * answer and exit — none of them wants a Fastify instance, a Herdr socket or a
 * registered static root behind them.
 *
 * `allowPositionals` is not optional here: without it `parseArgs` THROWS on
 * `harness stop` rather than ignoring it.
 */
const { values, positionals } = parseArgs({
  options: {
    port: { type: 'string' },
    'no-open': { type: 'boolean', default: false },
    version: { type: 'boolean', default: false },
    /** Replaces a file `init` would otherwise keep, including one we did not write. */
    force: { type: 'boolean', default: false },
  },
  allowPositionals: true,
});

if (values.version) {
  console.log(packageVersion() ?? 'unknown');
  process.exit(0);
}

const command = positionals[0];
if (command === 'init') {
  runInit(values.force);
  process.exit(0);
} else if (command === 'stop') {
  await runStop();
  process.exit(0);
} else if (command !== undefined) {
  console.error(`[harness] not a command: ${command}`);
  console.error('[harness] usage: harness [--port <n>] [--no-open] | harness init [--force] | harness stop | harness --version');
  process.exit(1);
}

/**
 * Puts the files the agents are told about where Claude Code reads them,
 * merges our one detection rule into Herdr's manifest, and allows the tools
 * agents use so they do not stop to ask at every one.
 *
 * Never clobbers by default. These are the human's own files in the human's own
 * home, and an overwrite is discovered later, by something behaving differently
 * for no visible reason.
 */
function runInit(force: boolean): void {
  for (const f of installClaudeFiles(force)) {
    const note = f.outcome === 'kept' ? ' — yours differs, use --force to replace' : '';
    console.log(`[harness] ${f.outcome.padEnd(9)} ${f.path}${note}`);
  }

  const { outcome, state } = installHerdrRule(force);
  console.log(`[harness] herdr: ${herdrRuleNote(outcome, state)}`);
  if (outcome === 'wrote') {
    console.log('[harness] this file shadows Herdr\'s own updates — re-run `harness init` to refresh it');
  }

  const granted = grantPermissions();
  console.log(`[harness] permissions: ${permissionsNote(granted.outcome, granted.state)}`);
}

/**
 * One sentence for both the terminal and the browser. Three of the five
 * outcomes change nothing, so the sentence IS the result — a caller that drops
 * it leaves a button that appears to do nothing at all.
 */
function herdrRuleNote(outcome: HerdrRuleOutcome, state: HerdrRuleState): string {
  switch (outcome) {
    case 'wrote':
      return `wrote ${state.path}${state.remoteVersion ? `, merged from remote ${state.remoteVersion}` : ''}`;
    case 'kept':
      return `kept the override already at ${state.path} — it is not ours, so replacing it needs force`;
    case 'upstream':
      return state.installed && state.ours
        ? `Herdr detects this dialog itself now — delete ${state.path}, which is still shadowing its manifest`
        : 'Herdr detects this dialog itself now, so no override is needed';
    case 'no-remote':
      return 'Herdr has not fetched a claude manifest yet, so there is nothing to merge into';
    case 'unavailable':
      return 'the detection rule is not beside this build — run `npm run build`';
  }
}

/** `herdrRuleNote`'s reason: two of the three outcomes change nothing. */
function permissionsNote(outcome: PermissionsOutcome, state: PermissionsState): string {
  const still = state.overridden.length > 0
    ? `; ${state.overridden.join(', ')} in deny/ask still wins over it`
    : '';
  switch (outcome) {
    case 'wrote':
      return `allowed ${state.missing.join(', ')} in ${state.path} — agents no longer ask first${still}`;
    case 'granted':
      return `already allowed in ${state.path}${still}`;
    case 'unreadable':
      return `${state.path} is not JSON this can merge into — left alone`;
  }
}

/**
 * `running()` rather than the lockfile's pid, which is the whole point: it
 * probes the recorded port before believing anything, so a stale lock left by a
 * crash cannot make this kill an unrelated process that inherited the pid.
 */
async function runStop(): Promise<void> {
  const it = await running();
  if (!it) {
    console.log('[harness] not running');
    return;
  }
  // Asked over HTTP rather than signalled, because only the route broadcasts:
  // viewers are told the cockpit is ending and close their own tabs, where a
  // SIGTERM leaves them pointing at a dead port forever. The signal cannot be
  // taught to do this — `tsx watch` reloads the dev server with the same one,
  // so `shutdown` must stay silent on it. It remains the escalation for a
  // harness that has stopped answering, which is the one case `running()`
  // probing the port a moment ago does not rule out.
  try {
    if ((await fetch(`${urlFor(it.port)}/api/quit`, { method: 'POST' })).ok) {
      console.log(`[harness] stopped harness on ${it.port}`);
      return;
    }
  } catch { /* wedged or gone; the signal below is the answer either way */ }

  try {
    process.kill(it.pid, 'SIGTERM');
  } catch (err) {
    // It answered a moment ago and is gone now, or belongs to another user.
    // Either way this command's whole point is being gentler than `pkill`, so
    // it says what happened rather than throwing a stack at someone.
    const code = (err as { code?: string }).code;
    console.error(`[harness] could not stop pid ${it.pid} on ${it.port}: ${code ?? (err as Error).message}`);
    return;
  }
  console.log(`[harness] stopped harness on ${it.port}`);
}

/**
 * The version belongs to the package, and where that sits differs between the
 * two trees this runs in: `dist/server.js` has it one level up, `server/src/`
 * has `server/package.json` there — which is private and carries no version at
 * all. So take the first manifest above us that actually has one.
 */
function packageVersion(): string | null {
  for (const rel of ['../package.json', '../../package.json']) {
    try {
      const { version } = JSON.parse(
        readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'),
      ) as { version?: unknown };
      if (typeof version === 'string') return version;
    } catch { /* not there, or not readable — try the next one up */ }
  }
  return null;
}

/**
 * The directory above `dist/` when built, which is the package root `npm
 * install -g` replaces; `server/` when not, which no install ever matches.
 * Realpath'd because that is what `updatable` compares it against.
 */
const packageRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)));

/**
 * Transport only. Herdr owns the session, the transcripts own the content, and
 * `Board` owns the join — nothing here holds state beyond the socket set.
 *
 * Built, this process serves the browser itself and /api and /ws are
 * same-origin off the one port. In development there is no build beside it, so
 * Vite serves the page and proxies both back here.
 */

/**
 * Still `logger: false`: the terminal stays quiet, and `log.ts` takes what is
 * worth keeping to a file instead. A pino transport would give the same lines
 * plus a dependency and a stdout nobody asked for.
 */
const app = Fastify({ logger: false });
const clients = new Set<WebSocket>();

/**
 * A route that threw rather than answering — a bug here, not a Herdr failure,
 * which is why it is separate from `act`. Fastify still sends its own 500; this
 * only makes sure the stack does not vanish with the response.
 */
app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
  logError(`${err.statusCode ?? 500} ${req.method} ${req.url}`, err);
  void reply.code(err.statusCode ?? 500).send({ error: err.message });
});

/** See `origin.ts` — this is the only thing standing in front of an unauthenticated API. */
app.addHook('onRequest', async (req, reply) => {
  if (!admits(req.headers.host, req.headers.origin)) {
    return reply.code(403).send({ error: 'only local, same-origin requests are accepted' });
  }
});

function broadcast(event: ServerEvent): void {
  const payload = JSON.stringify(event);
  for (const c of clients) {
    if (c.readyState === c.OPEN) c.send(payload);
  }
}

const history = new History();
/** What the human has delegated, per checkout. Keyed on a path, so it persists. */
const projects = new Projects();
/** Row tints, keyed on a pane id and kept across restarts — see `shades.ts`. */
const shades = new Shades();
const prefs = new PrefsStore();
let herdrError: string | undefined;

// `board` is captured, not called, at construction time — both callbacks fire
// only after herdr.start() below.
const herdr = new Herdr(
  () => board.schedule(),
  (connected, error) => {
    // The board dims and recovers on its own, so this transition leaves no
    // trace anyone can go back to — and "it went blank for a minute" is exactly
    // the report that needs one.
    log(connected ? 'herdr connected' : `herdr disconnected${error ? `: ${error}` : ''}`);
    herdrError = error;
    broadcast({
      type: 'herdr',
      connected,
      ...(error ? { error } : {}),
      ...(herdr.warning ? { warning: herdr.warning } : {}),
    });
    if (connected) board.schedule();
  },
);

/**
 * Side conversations, forked off an agent's session. Constructed before the
 * board because the board tells it when a session ends — by the pane closing or
 * by `/clear` — and a fork of a conversation that is gone has nothing to answer
 * out of. Two per agent at most: the aside it is asked questions in, and the
 * run fork its ▶ runs go to.
 */
const asides = new Aside(herdr, ASIDE_FORK);
const runs = new Aside(herdr, RUN_FORK);
/** The route segment each fork is served under. Same routes, so one loop each. */
const FORKS = [['aside', asides], ['run', runs]] as const;

/** Conversations kept out of reach of pruning — see `archive.ts`. */
const archive = new Archive();

const board = new Board(
  herdr,
  history,
  projects,
  shades,
  archive,
  prefs,
  () => {
    broadcast({ type: 'agents', agents: board.agents(), workspaces: board.workspaceRows() });
    broadcast({ type: 'recent', recent: board.recent() });
  },
  (paneId) => { for (const [, fork] of FORKS) void fork.close(paneId).catch(() => {}); },
);

/**
 * The limits are read through an agent of our own, so no working agent has to
 * give up a turn to answer a question that was never about it.
 */
const usage = new Usage(herdr);

/** A fresh agent of our own, pinged to wake agents stalled on API timeouts. */
const ping = new Ping(herdr);

/** Each conversation's running brief, kept current by an agent of our own while its panel is open. */
const summaries = new Summaries(herdr, board);

/**
 * Which account those limits belong to, and the way to a different one when it
 * runs out. It drives the `claude` CLI's own auth commands and handles no
 * credentials of its own.
 */
const account = new Account(herdr);

/** Subagent transcripts are read on demand only — they run to hundreds of KB. */
const subagentTranscripts = new Transcripts();

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

app.get<{ Params: { paneId: string }; Querystring: { turn?: string } }>(
  '/api/agents/:paneId/feed',
  async (req, reply) => {
    const row = board.row(req.params.paneId);
    if (!row) return reply.code(404).send({ error: 'no such agent' });

    const turns = feedTurns(board.entries(req.params.paneId), row.cwd);
    const index = req.query.turn !== undefined ? Number(req.query.turn) : turns.length - 1;
    const page: FeedPage = {
      turn: Number.isInteger(index) ? (turns[index] ?? null) : null,
      totalTurns: turns.length,
    };
    return page;
  },
);

app.get<{ Params: { paneId: string; agentId: string } }>(
  '/api/agents/:paneId/subagent/:agentId',
  async (req, reply) => {
    const row = board.row(req.params.paneId);
    if (!row?.transcriptPath) return reply.code(404).send({ error: 'no transcript' });

    const path = subagentPathFor(row.transcriptPath, req.params.agentId);
    if (!path) return reply.code(404).send({ error: 'subagent transcript is not on disk' });

    // `sidechain` is not optional here: every entry in a subagent transcript
    // carries `isSidechain: true`, so without it this returned an empty list
    // for every subagent that has ever run.
    const entries: FeedEntry[] = feedTurns(subagentTranscripts.entries(path), row.cwd, {
      sidechain: true,
    }).flatMap((t) => t.entries);
    return { entries };
  },
);

/**
 * Every subagent of one agent. Read from the subagents directory rather than
 * from the parent's tool results, so a subagent that is still running — the one
 * worth watching — is listed too.
 */
app.get<{ Params: { paneId: string } }>('/api/agents/:paneId/subagents', async (req, reply) => {
  const row = board.row(req.params.paneId);
  if (!row) return reply.code(404).send({ error: 'no such agent' });
  if (!row.transcriptPath) return { subagents: [] } satisfies SubagentsView;

  const view: SubagentsView = {
    subagents: subagentRows(
      board.entries(req.params.paneId),
      row.transcriptPath,
      row.cwd,
      row.status,
      subagentTranscripts,
    ),
  };
  return view;
});

app.get<{ Params: { paneId: string } }>('/api/agents/:paneId/summary', async (req, reply) => {
  const row = board.row(req.params.paneId);
  if (!row) return reply.code(404).send({ error: 'no such agent' });
  // An archived summary is the copy, frozen with the conversation: nothing
  // follows it, and a job for it would write the session's own file instead.
  const kept = archive.summaryPath(row.paneId);
  if (kept) return summaries.view(row, kept) satisfies SummaryView;
  // Read on every tick the panel is open, which is the only thing that keeps a
  // summary current — see `Summaries`.
  summaries.follow(row.paneId);
  const view: SummaryView = summaries.view(row);
  return view;
});

/**
 * Rebuilds the summary from the first turn. Queued, not awaited: a job can take
 * a minute, and `app.close()` waits on requests in flight.
 */
app.post<{ Params: { paneId: string } }>('/api/agents/:paneId/summary', async (req, reply) => {
  const row = board.row(req.params.paneId);
  if (!row) return reply.code(404).send({ error: 'no such agent' });
  if (archive.row(row.paneId)) return reply.code(409).send({ error: 'an archived summary is kept as it was' });
  return act(reply, async () => summaries.request(row.paneId, true));
});

/**
 * This agent's aside or run fork, if it has one. The parent's own entries go in
 * because the fork's exchange is defined against them — the fork's transcript
 * holds the parent's whole conversation, and only the parent can say which part
 * of it is inherited.
 */
for (const [path, fork] of FORKS) {
  app.get<{ Params: { paneId: string } }>(`/api/agents/:paneId/${path}`, async (req, reply) => {
    const row = board.row(req.params.paneId);
    if (!row) return reply.code(404).send({ error: 'no such agent' });

    try {
      const view: AsideView = await fork.view(row, board.entries(req.params.paneId));
      return view;
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
  });
}

/**
 * Every fork this agent has had, read back off disk by the sessions the board
 * recorded — the closed row's form of the two routes above, where the forks'
 * panes are gone and their names point nowhere. Nothing is asked of Herdr, and
 * nothing here reaches the changelist or the contention join: the fork's file
 * holds the parent's writes, and diffing it would claim them again.
 */
app.get<{ Params: { paneId: string } }>('/api/agents/:paneId/forks', async (req, reply) => {
  const row = board.row(req.params.paneId);
  if (!row) return reply.code(404).send({ error: 'no such agent' });
  const entries = board.entries(req.params.paneId);
  const byKind = new Map<string, Aside>(FORKS);
  const view: ForksView = {
    forks: row.forks.map((ref) => ({
      ...ref,
      view: byKind.get(ref.kind)?.recall(row, entries, ref.sessionUuid) ?? null,
    })),
  };
  return view;
});

app.get<{ Params: { paneId: string } }>('/api/agents/:paneId/diff', async (req, reply) => {
  const row = board.row(req.params.paneId);
  if (!row) return reply.code(404).send({ error: 'no such agent' });

  const diff = buildAgentDiff(board.entries(req.params.paneId), row.cwd);
  const contention = board.contention(req.params.paneId);
  const annotated: AgentDiff = {
    files: diff.files.map((f) => {
      const others = contention.get(f.path);
      return others ? { ...f, contendedWith: others } : f;
    }),
  };
  return annotated;
});

/**
 * One file this agent may be asked about, as it is on disk now — what the diff
 * view's copy button hands you, and what the file panel reads when you click a
 * reference. A path THIS agent wrote is admitted wherever it lives; anything
 * else must resolve inside the agent's own cwd. That check is not decoration, it
 * is the only thing standing between a browser with no auth and every file on
 * the machine, and it lives in `readAgentFile` so there is one of it.
 */
app.get<{ Params: { paneId: string }; Querystring: { path?: string } }>(
  '/api/agents/:paneId/file',
  async (req, reply) => {
    const row = board.row(req.params.paneId);
    if (!row) return reply.code(404).send({ error: 'no such agent' });

    try {
      return (await readAgentFile(
        row.cwd,
        req.query.path ?? '',
        touchedPaths(board.entries(req.params.paneId)),
      )) satisfies FileContent | FileCandidates;
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }
  },
);

/**
 * Shows that same file selected in Finder or Explorer, through the same check
 * as reading it.
 */
app.post<{ Params: { paneId: string }; Body: { path?: unknown } }>(
  '/api/agents/:paneId/file/reveal',
  async (req, reply) => {
    const row = board.row(req.params.paneId);
    if (!row) return reply.code(404).send({ error: 'no such agent' });
    const requested = typeof req.body?.path === 'string' ? req.body.path : '';
    let path: string;
    try {
      path = await agentFilePath(row.cwd, requested, touchedPaths(board.entries(req.params.paneId)));
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }
    await reveal(path);
    return { ok: true };
  },
);

// A pasted picture arrives as its own bytes, typed by the browser; nothing else
// here is sent as anything but JSON.
app.addContentTypeParser(PASTE_TYPES, { parseAs: 'buffer', bodyLimit: PASTE_MAX_BYTES }, (_req, body, done) => {
  done(null, body);
});

/**
 * A picture pasted into a prompt box, written under `~/.harness/pastes` for the
 * agent to `Read` — the answer is the path the prompt names. Behind `origin.ts`
 * like every route.
 */
app.post('/api/pastes', async (req, reply) => {
  const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim();
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    return reply.code(400).send({ error: 'that paste held no picture' });
  }
  try {
    return { path: savePaste(type, req.body) };
  } catch (err) {
    return reply.code(415).send({ error: (err as Error).message });
  }
});

/**
 * An image file's bytes, for the file panel's `<img>` — through the same
 * containment check as the text read above. SVG can carry script, so it is
 * served under `sandbox`: drawn by `<img>` none runs anyway, and opened at this
 * URL directly none runs either.
 */
app.get<{ Params: { paneId: string }; Querystring: { path?: string } }>(
  '/api/agents/:paneId/file/raw',
  async (req, reply) => {
    const row = board.row(req.params.paneId);
    if (!row) return reply.code(404).send({ error: 'no such agent' });
    try {
      const img = await readAgentImage(row.cwd, req.query.path ?? '', touchedPaths(board.entries(req.params.paneId)));
      return reply
        .type(img.type)
        .header('Content-Security-Policy', 'sandbox')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'no-store')
        .send(img.data);
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }
  },
);

/**
 * One image out of a tool result in this agent's own transcript — never a
 * subagent's or a fork's, which are other files. The content type comes from
 * the block's `media_type`, which `imageOf` admits only for the four raster
 * types the model takes, so nothing served here can carry script. A result
 * never changes once written, hence the long cache.
 */
app.get<{ Params: { paneId: string }; Querystring: { tool?: string; n?: string } }>(
  '/api/agents/:paneId/image',
  async (req, reply) => {
    if (!board.row(req.params.paneId)) return reply.code(404).send({ error: 'no such agent' });
    const n = Number(req.query.n ?? 0);
    const img = Number.isInteger(n) && req.query.tool
      ? imageOf(board.entries(req.params.paneId), req.query.tool, n)
      : null;
    if (!img) return reply.code(404).send({ error: 'that image is not in this transcript' });
    return reply
      .type(img.mediaType)
      .header('Cache-Control', 'private, max-age=86400, immutable')
      .header('X-Content-Type-Options', 'nosniff')
      .send(img.data);
  },
);

/**
 * The one place raw terminal text reaches the browser. We do not parse
 * permission prompts, so a blocked agent shows its pane verbatim.
 */
app.get<{ Params: { paneId: string } }>('/api/agents/:paneId/blocked', async (req, reply) => {
  try {
    const view: BlockedView = { paneId: req.params.paneId, text: await herdr.read(req.params.paneId, 80) };
    return view;
  } catch (err) {
    return reply.code(503).send({ error: (err as Error).message });
  }
});

/**
 * What a bash-mode run is printing while it runs, for the panel that started
 * it — asked of the run fork's pane, which is not a board row, so this looks
 * up none. The WHOLE visible pane, for `prompt`'s reason: a long output pushes
 * the echo up past any fixed window.
 */
app.get<{ Params: { paneId: string }; Querystring: { head?: string } }>(
  '/api/agents/:paneId/shell',
  async (req, reply) => {
    try {
      return { lines: shellTail(await herdr.read(req.params.paneId), req.query.head ?? '') } satisfies ShellTail;
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
  },
);

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function act(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return { ok: true };
  } catch (err) {
    // Every action route funnels through here, so this is the one place that
    // sees a Herdr request fail. The browser shows the message and the human
    // moves on; the log is what still has it an hour later.
    logError('action failed', err);
    return reply.code(503).send({ error: (err as Error).message });
  }
}

app.post<{ Params: { paneId: string }; Body: { text?: string } }>(
  '/api/agents/:paneId/prompt',
  async (req, reply) => {
    const text = req.body?.text?.trim();
    if (!text) return reply.code(400).send({ error: 'text is required' });
    return act(reply, () => herdr.prompt(req.params.paneId, text));
  },
);

/**
 * Runs a fenced block through Claude Code's bash mode in this agent's RUN FORK,
 * starting one if there is none — so the output and the fork's reading of it
 * land in the fork's transcript and never in the agent's, and the first run
 * costs a fork start of ~10s. The block arrives as written and is turned into
 * the `!` line here — the browser cannot have anything typed that `bashMode`
 * would not have produced.
 */
app.post<{ Params: { paneId: string }; Body: { code?: unknown; language?: unknown } }>(
  '/api/agents/:paneId/shell',
  async (req, reply) => {
    const row = board.row(req.params.paneId);
    if (!row) return reply.code(404).send({ error: 'no such agent' });
    const { code, language } = req.body ?? {};
    const command = typeof code === 'string'
      ? bashMode(code, typeof language === 'string' ? language : null)
      : null;
    if (!command) return reply.code(400).send({ error: 'not a runnable shell block' });
    return act(reply, () => runs.send(row, board.entries(req.params.paneId), `! ${command}`));
  },
);

/**
 * Switches ONE agent, down the same prompt seam every other slash command
 * takes. The route exists for the two lines around the send: `/model` also
 * saves the alias machine-wide, so the value it is about to overwrite is
 * recorded first and put back once the write lands. See `hold`.
 *
 * Held before the send rather than after, so a `/model` that arrives at the
 * agent before this process gets back to it is still covered. A send that
 * fails leaves a hold nothing will ever satisfy, and it expires unused.
 *
 * The alias is also remembered against the pane, which is the only thing left
 * that knows this agent is not on the machine default — the settings file no
 * longer says so, and the context meter reads its window off exactly that.
 */
app.post<{ Params: { paneId: string }; Body: { alias?: string } }>(
  '/api/agents/:paneId/model',
  async (req, reply) => {
    const alias = req.body?.alias;
    if (typeof alias !== 'string' || !(MODELS as readonly string[]).includes(alias)) {
      return reply.code(400).send({ error: `model must be one of ${MODELS.join(', ')}` });
    }
    return act(reply, async () => {
      hold('model', alias, configuredAlias());
      board.switched(req.params.paneId, alias);
      await herdr.prompt(req.params.paneId, `/model ${alias}`);
    });
  },
);

/**
 * The same seam and the same hold, for the same reason — `/effort` also saves
 * machine-wide, writing `effortLevel` to `~/.claude/settings.json` as the
 * default for new sessions.
 *
 * `max` takes no hold: it is session-scoped in the CLI, which writes nothing
 * for it, so there is nothing about to move and a hold would wait out its whole
 * expiry for a write that never comes.
 *
 * The level is also remembered against the pane, for the alias's reason: a
 * `/effort` queues behind the whole turn at a busy agent, so until this the
 * header answered with the level of a request made before the click.
 */
app.post<{ Params: { paneId: string }; Body: { level?: string } }>(
  '/api/agents/:paneId/effort',
  async (req, reply) => {
    const level = req.body?.level;
    if (typeof level !== 'string' || !(EFFORTS as readonly string[]).includes(level)) {
      return reply.code(400).send({ error: `effort must be one of ${EFFORTS.join(', ')}` });
    }
    return act(reply, async () => {
      if (level !== 'max') hold('effortLevel', level, configuredEffort());
      board.switchedEffort(req.params.paneId, level);
      await herdr.prompt(req.params.paneId, `/effort ${level}`);
    });
  },
);

for (const [path, fork] of FORKS) {
  /**
   * Prompts the fork, forking one off this agent's session if there is none
   * yet. The first prompt is slow — a tab, a launch, and Claude Code loading a
   * forked transcript — so the browser says so rather than looking hung.
   */
  app.post<{ Params: { paneId: string }; Body: { text?: string } }>(
    `/api/agents/:paneId/${path}`,
    async (req, reply) => {
      const row = board.row(req.params.paneId);
      if (!row) return reply.code(404).send({ error: 'no such agent' });
      const text = req.body?.text?.trim();
      if (!text) return reply.code(400).send({ error: 'text is required' });

      return act(reply, () => fork.send(row, board.entries(req.params.paneId), text));
    },
  );

  /**
   * Ends the fork. Also how you refork one: with no fork left, the next prompt
   * takes a fresh copy of wherever the parent has got to since.
   */
  app.post<{ Params: { paneId: string } }>(`/api/agents/:paneId/${path}/close`, async (req, reply) =>
    act(reply, () => fork.close(req.params.paneId)),
  );
}

/**
 * Unblocking is optimistic by design: we send the keystroke without knowing
 * what the prompt is, then the client re-reads the pane to show what happened —
 * bar the one Enter `answerKeys` refuses (`enterDeclines`).
 */
app.post<{ Params: { paneId: string }; Body: { keys?: string[] } }>(
  '/api/agents/:paneId/keys',
  async (req, reply) => {
    const keys = req.body?.keys;
    if (!Array.isArray(keys) || keys.length === 0) {
      return reply.code(400).send({ error: 'keys is required' });
    }
    return act(reply, () => herdr.answerKeys(req.params.paneId, keys));
  },
);

/**
 * Answers a prompt that wants words rather than a number — the "tell Claude
 * what to do differently" branch of a permission dialog. Same optimism as the
 * key buttons: we do not parse the prompt, we type and let the human re-read.
 */
app.post<{ Params: { paneId: string }; Body: { text?: string } }>(
  '/api/agents/:paneId/text',
  async (req, reply) => {
    const text = req.body?.text?.trim();
    if (!text) return reply.code(400).send({ error: 'text is required' });
    return act(reply, () => herdr.sendText(req.params.paneId, text));
  },
);

/**
 * "Is what I am looking at actually current?" — the answer to being starved of
 * the event stream by a newer subscriber, which is invisible from our side and
 * never heals on its own. Reclaims the stream AND resyncs, because either one
 * alone leaves half the problem.
 */
app.post('/api/refresh', async () => {
  herdr.reconnect();
  board.schedule();
  return { ok: true };
});

/**
 * Wakes agents stalled on API timeouts by pinging a fresh agent — see
 * `ping.ts`. The browser's `↻` sends this after `/api/refresh` rather than the
 * refresh doing it: that route is also how a probe hands the event stream back
 * (invariant 2), and it must stay instant and free rather than start a session.
 */
app.post('/api/ping', async (_req, reply) => act(reply, () => ping.send()));

/**
 * Ends the cockpit, not the agents — they are Herdr's, and they keep running.
 *
 * Deferred rather than awaited: `shutdown` ends in `app.close()`, which waits
 * for in-flight requests, so awaiting it inside a handler would be this request
 * waiting on itself. `setImmediate` and not `process.nextTick` — the nextTick
 * queue drains BEFORE promise microtasks, so it would start the shutdown before
 * Fastify had serialised this reply.
 *
 * The broadcast is what every viewer needs: the reply reaches the one tab that
 * asked, and a working session has had sixteen open.
 */
app.post('/api/quit', async () => {
  broadcast({ type: 'quit' });
  setImmediate(() => shutdown('POST /api/quit'));
  return { ok: true };
});

/**
 * The account's limits. No pane in the path: `usage.ts` keeps an agent of its
 * own for this, so reading them costs no working agent a turn.
 */
app.post('/api/usage', async (_req, reply) => {
  try {
    const view: UsageView = await usage.read();
    // Hung on the live account so the one you switch away from keeps its last
    // numbers. Best-effort by construction: the reading is what was asked for,
    // and failing to cache it must never turn it into a 503.
    await account.recordUsage(view.limits).catch(() => {});
    return view;
  } catch (err) {
    return reply.code(503).send({ error: (err as Error).message });
  }
});

/**
 * Who those limits are being spent by, and switching to somebody else.
 *
 * Settings' discipline rather than the board's: one read, and every write
 * answers with the whole view back, so the panel can never hold an opinion that
 * disagrees with `claude auth status`. It is deliberately NOT on the heartbeat —
 * that rebuilds wholesale every 3s (invariant 6), and a `claude` process every
 * 3s is a cost the board must never take on for a line of text at its foot.
 *
 * `GET` is also what finishes a pending login: `view()` settles one, so the
 * browser polling this while a login is open is the whole of the waiting.
 */
app.get('/api/account', async (_req, reply) => {
  try {
    const view: AccountView = await account.view();
    return view;
  } catch (err) {
    return reply.code(503).send({ error: (err as Error).message });
  }
});

/**
 * A switch can fail with the human LOGGED OUT — the logout lands and the pane
 * does not — so unlike the other actions this one's message is the whole of what
 * they have to go on, and it is logged as well as returned.
 */
app.post<{ Body: { email?: string } }>('/api/account/switch', async (req, reply) => {
  try {
    const view: AccountView = await account.switchTo(req.body?.email ?? null);
    return view;
  } catch (err) {
    logError('account switch failed', err);
    return reply.code(503).send({ error: (err as Error).message });
  }
});

app.post('/api/account/logout', async (_req, reply) => {
  try {
    const view: AccountView = await account.logout();
    return view;
  } catch (err) {
    logError('account logout failed', err);
    return reply.code(503).send({ error: (err as Error).message });
  }
});

/**
 * What the human calls a profile. Ours alone — Claude Code never sees it — and
 * keyed on the account rather than the address, since two accounts share one.
 * A blank label clears it back to the address, the same reset the rules box has.
 */
app.post<{ Body: { email?: string; orgId?: string | null; label?: string } }>(
  '/api/account/label',
  async (req, reply) => {
    const { email, orgId = null, label } = req.body ?? {};
    if (typeof email !== 'string' || typeof label !== 'string'
      || (orgId !== null && typeof orgId !== 'string')) {
      return reply.code(400).send({ error: 'email and label are required, orgId may be null' });
    }
    try {
      // Null is a key that no longer names an account — the same answer its
      // neighbours give for a space or an agent that is not there. Answering
      // the whole view would hand back the old name with nothing saying why.
      const view: AccountView | null = await account.label({ email, orgId }, label);
      return view ?? reply.code(404).send({ error: 'no such account' });
    } catch (err) {
      return reply.code(503).send({ error: (err as Error).message });
    }
  },
);

/** Gives up on a login nobody is going to finish, and closes its pane. */
app.post('/api/account/abandon', async (_req, reply) => {
  try {
    const view: AccountView = await account.abandon();
    return view;
  } catch (err) {
    return reply.code(503).send({ error: (err as Error).message });
  }
});

app.post<{ Params: { paneId: string } }>('/api/agents/:paneId/interrupt', async (req, reply) =>
  act(reply, () => herdr.sendKeys(req.params.paneId, ['escape'])),
);

app.post<{ Params: { paneId: string } }>('/api/agents/:paneId/focus', async (req, reply) =>
  act(reply, () => herdr.focus(req.params.paneId)),
);

/**
 * RECENT is ours, not Herdr's, so forgetting is a local edit — no socket call.
 * Both routes broadcast so every open tab drops the row at once.
 */
app.post<{ Params: { paneId: string } }>('/api/recent/:paneId/remove', async (req) => {
  history.forget(req.params.paneId);
  broadcast({ type: 'recent', recent: board.recent() });
  return { ok: true };
});

app.post('/api/recent/clear', async () => {
  history.clear();
  broadcast({ type: 'recent', recent: board.recent() });
  return { ok: true };
});

/**
 * Keeps a conversation — a RECENT row, or a live one, which is closed first with
 * its forks so their transcripts are final. A live row is only in RECENT once a
 * resync has seen its pane go (`history.remember`), and archiving before that
 * would let the resync put it back after the `forget` below; hence the wait.
 * Answers the archived row's id, for the view to follow.
 */
app.post<{ Params: { paneId: string } }>('/api/agents/:paneId/archive', async (req, reply) => {
  const { paneId } = req.params;
  if (board.showing(paneId)) {
    if (!board.row(paneId)?.live) {
      return reply.code(409).send({ error: 'only a running or closed conversation can be archived' });
    }
    try {
      for (const [, fork] of FORKS) await fork.close(paneId).catch(() => {});
      await herdr.closePane(paneId);
      board.schedule();
      for (let i = 0; i < 25 && board.showing(paneId); i++) await new Promise((r) => setTimeout(r, 200));
    } catch (err) {
      logError('archive: closing the agent failed', err);
      return reply.code(503).send({ error: `could not close the agent first: ${(err as Error).message}` });
    }
    if (board.showing(paneId)) {
      return reply.code(503).send({ error: 'the agent is still running after closing it — try again in a moment' });
    }
  }
  const row = history.all().find((r) => r.paneId === paneId);
  if (!row) return reply.code(404).send({ error: 'that conversation is not in RECENT' });
  try {
    const kept = archive.add(row);
    history.forget(paneId);
    broadcast({ type: 'recent', recent: board.recent() });
    broadcast({ type: 'archive', archive: archive.view() });
    return { paneId: kept.paneId };
  } catch (err) {
    return reply.code(409).send({ error: (err as Error).message });
  }
});

/**
 * Back into RECENT, and the copy deleted — only while the original transcript
 * is still on disk. Past that the copy is all there is, and a RECENT row
 * pointing at nothing would read as an empty conversation.
 */
app.post<{ Params: { paneId: string } }>('/api/archive/:paneId/restore', async (req, reply) => {
  const original = archive.original(req.params.paneId);
  if (!original) return reply.code(404).send({ error: 'that conversation is not archived' });
  if (!original.transcriptPath || !existsSync(original.transcriptPath)) {
    return reply.code(409).send({
      error: 'the original transcript has been pruned, so the archive is the only copy left — it stays archived',
    });
  }
  history.remember(original);
  archive.remove(req.params.paneId);
  broadcast({ type: 'recent', recent: board.recent() });
  broadcast({ type: 'archive', archive: archive.view() });
  return { paneId: original.paneId };
});

app.post<{ Params: { paneId: string } }>('/api/archive/:paneId/delete', async (req, reply) => {
  if (!archive.row(req.params.paneId)) return reply.code(404).send({ error: 'that conversation is not archived' });
  try {
    archive.remove(req.params.paneId);
  } catch (err) {
    return reply.code(503).send({ error: `could not delete the archive: ${(err as Error).message}` });
  }
  broadcast({ type: 'archive', archive: archive.view() });
  return { ok: true };
});

/** Herdr's own constraint on agent names; a rejected slug fails the whole start. */
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

app.post<{ Params: { paneId: string }; Body: { name?: string } }>(
  '/api/agents/:paneId/rename',
  async (req, reply) => {
    const name = req.body?.name?.trim();
    if (!name || !NAME_RE.test(name)) {
      return reply.code(400).send({ error: 'name must match [a-z][a-z0-9_-]{0,31}' });
    }
    return act(reply, async () => {
      await herdr.rename(req.params.paneId, name);
      board.schedule();
    });
  },
);

/**
 * What a start in `dir` is granted. Auto-accept also re-asserts the bypass
 * warning's acceptance — a no-op once the key is set, and without it an agent
 * whose settings lost the key since the box was ticked sits at that warning.
 * Best-effort: the warning is still answerable in the pane.
 */
function startGrant(dir: string): Checkout {
  const grant = projects.grantOf(dir);
  if (grant.autoAccept) {
    try {
      acceptBypassWarning();
    } catch (err) {
      logError('could not accept the bypass-mode warning', err);
    }
  }
  return grant;
}

/**
 * Starting an agent is one click: no name, no directory, no placement. The
 * directory belongs to the space, and `agent.start` takes none of its own — it
 * comes from the pane, so the tab is created in the space's dir first.
 */
app.post<{ Params: { id: string } }>('/api/workspaces/:id/agents', async (req, reply) => {
  const space = board.workspace(req.params.id);
  if (!space) return reply.code(404).send({ error: 'no such space' });
  if (!space.dir) return reply.code(400).send({ error: 'set a directory for this space first' });

  const name = board.nextAgentName(space.label);
  // Read once and passed to both: what the flag said and what the pane is
  // remembered as running have to be the same answer — see `startArgs`.
  const alias = modelDefault();
  if (mayTrust(space.dir)) trustFolder(space.dir);
  try {
    // ~4s of waiting inside there, and the button says so. A start that fails
    // leaves no tab behind — see `launchAgent`.
    const paneId = await herdr.launchAgent(
      name,
      { workspaceId: space.id, cwd: space.dir, label: name },
      startArgs(startGrant(space.dir), alias),
    );
    // After the launch, so a start that threw records nothing: the pane it
    // would name was closed, and the id is Herdr's to hand to somebody else.
    if (alias) board.startedOn(paneId, alias);
    board.schedule();
    return { ok: true, paneId, name };
  } catch (err) {
    return reply.code(503).send({ error: (err as Error).message });
  }
});

/**
 * A dormant pane's conversation, started again in the pane that holds it — see
 * `dormantSession`. Pressed by the human and never on the cockpit's own: a
 * heartbeat can catch a pane Herdr is about to type its own resume into, and
 * the shell may be somebody's by now. A `claude` that never ran leaves the row
 * dormant to be pressed again; one that ran and exited — measured on a session
 * that did not exist — makes Herdr clear the session like any exit, and the row
 * moves to RECENT. Either way the pane stays, holding what went wrong.
 */
app.post<{ Params: { paneId: string } }>('/api/agents/:paneId/resume', async (req, reply) => {
  const row = board.row(req.params.paneId);
  if (!row?.dormant || !row.sessionUuid) {
    return reply.code(409).send({ error: 'nothing to resume in this pane' });
  }
  const alias = modelDefault();
  // Its own name unless Herdr still holds it — a resume that died before this
  // one can leave its launch registered, pending, under exactly that name.
  const name = board.nextAgentName(row.name, row.paneId);
  try {
    await herdr.resumeIn(
      name,
      row.paneId,
      resumeArgs(row.sessionUuid, startArgs(startGrant(row.cwd), alias)),
    );
    if (alias) board.startedOn(row.paneId, alias);
    board.schedule();
    return { ok: true };
  } catch (err) {
    logError('resume failed', err);
    return reply.code(503).send({ error: (err as Error).message });
  }
});

/**
 * A space created from a picked folder is named after it and holds it from the
 * start. `cwd` goes to Herdr as well as the pin: a resync whose snapshot was
 * answered before this create prunes the pin, and the root shell sitting in
 * `dir` is then what `seedCwd` re-seeds it from.
 */
app.post<{ Body: { label?: string; dir?: string } }>('/api/workspaces', async (req, reply) => {
  let dir: string | undefined;
  if (req.body?.dir !== undefined) {
    const d = spaceDirOf(req.body.dir);
    if ('error' in d) return reply.code(400).send(d);
    dir = d.dir;
  }
  // Empty for a drive root, which leaves the name to Herdr.
  const label = req.body?.label || (dir ? basename(dir) : '');
  return act(reply, async () => {
    const r = await herdr.request<{ workspace: { workspace_id: string } }>('workspace.create', {
      ...(label ? { label } : {}),
      ...(dir ? { cwd: dir } : {}),
    });
    if (dir) board.setSpaceDir(r.workspace.workspace_id, dir);
    board.schedule();
  });
});

/**
 * The OS folder dialog — see `picker.ts`. Blocks until the human answers, and
 * null is a cancel rather than an error. One at a time, because a second would
 * open behind the first.
 */
app.post('/api/pick-dir', async (_req, reply) => {
  if (picking()) {
    return reply.code(409).send({ error: 'a folder dialog is already open — it may be behind this window' });
  }
  // A tab closed with the dialog up would otherwise leave it answering nobody,
  // and every later browse refused with the 409 above. The response's close,
  // not the request's: that one fires as soon as the body has been read.
  reply.raw.on('close', () => {
    if (!reply.raw.writableFinished) cancelPick();
  });
  try {
    return { dir: await pickDir() };
  } catch (err) {
    logError('folder dialog failed', err);
    return reply.code(503).send({ error: (err as Error).message });
  }
});

app.post<{ Params: { id: string }; Body: { label?: string } }>(
  '/api/workspaces/:id/rename',
  async (req, reply) => {
    const label = req.body?.label?.trim();
    if (!label) return reply.code(400).send({ error: 'label is required' });
    return act(reply, async () => {
      await herdr.request('workspace.rename', { workspace_id: req.params.id, label });
      board.schedule();
    });
  },
);

/**
 * The dir is ours, not Herdr's, so it is checked here — a path that does not
 * exist would otherwise fail much later, inside `tab.create`.
 */
function spaceDirOf(raw: string | undefined): { dir: string } | { error: string } {
  const dir = raw?.trim();
  if (!dir) return { error: 'dir is required' };
  // Resolved, so a trailing slash cannot hide the space's archive, which is
  // matched on this exact string.
  const resolved = resolve(dir.startsWith('~') ? join(homedir(), dir.slice(1)) : dir);
  return statSync(resolved, { throwIfNoEntry: false })?.isDirectory()
    ? { dir: resolved }
    : { error: `not a directory: ${resolved}` };
}

/**
 * The grants a request names, and only those: one left out is left alone.
 * Ticking auto-accept is also the human accepting Claude Code's bypass-mode
 * warning, so a key that cannot be written refuses the tick rather than grant
 * one whose every agent would stop at that warning.
 */
function setGrant(dir: string, body: Partial<Record<keyof Checkout, unknown>> | undefined): boolean {
  const patch: Partial<Checkout> = {};
  if (typeof body?.gitDelegated === 'boolean') patch.gitDelegated = body.gitDelegated;
  if (typeof body?.autoAccept === 'boolean') patch.autoAccept = body.autoAccept;
  if (Object.keys(patch).length === 0) return false;
  if (patch.autoAccept) acceptBypassWarning();
  projects.setGrant(dir, patch);
  // Not just this space: the grant is on the checkout, so every space pointed
  // at it has just changed. A resync is the only thing that reaches all of them.
  board.schedule();
  return true;
}

/**
 * The grants ride along rather than taking a route of their own: they are more
 * facts about the same resolved path, and this is the only place that already
 * turns what the human typed into one.
 */
app.post<{
  Params: { id: string };
  Body: { dir?: string; gitDelegated?: boolean; autoAccept?: boolean };
}>(
  '/api/workspaces/:id/dir',
  async (req, reply) => {
    if (!board.workspace(req.params.id)) return reply.code(404).send({ error: 'no such space' });
    const d = spaceDirOf(req.body?.dir);
    if ('error' in d) return reply.code(400).send(d);
    const resolved = d.dir;
    try {
      setGrant(resolved, req.body);
    } catch (err) {
      return reply.code(500).send({ error: `could not save the grant, so nothing changed: ${(err as Error).message}` });
    }
    board.setSpaceDir(req.params.id, resolved);
    return { ok: true, dir: resolved, ...projects.grantOf(resolved) };
  },
);

/**
 * An agent's slot and its shade are both ours alone, so like `/dir` above
 * neither goes near Herdr: no `act`, no `board.schedule()` — the setter's own
 * broadcast is the entire effect.
 *
 * `index` is a position within the agent's own space, and `null` releases it.
 * The board clamps it against the space as it stands, so a slot that has become
 * unreachable is not an error here.
 */
app.post<{ Params: { paneId: string }; Body: { index?: unknown } }>(
  '/api/agents/:paneId/lock',
  async (req, reply) => {
    const index = req.body?.index ?? null;
    if (index !== null && (!Number.isInteger(index) || (index as number) < 0)) {
      return reply.code(400).send({ error: 'index must be a non-negative integer or null' });
    }
    if (!board.row(req.params.paneId)?.live) {
      return reply.code(404).send({ error: 'no such agent' });
    }
    board.lock(req.params.paneId, index as number | null);
    return { ok: true, index };
  },
);

/** Releases every locked agent in one space — the header's ⇅. */
app.post<{ Params: { id: string } }>('/api/workspaces/:id/unlock', async (req, reply) => {
  if (!board.workspace(req.params.id)) return reply.code(404).send({ error: 'no such space' });
  board.unlockSpace(req.params.id);
  return { ok: true };
});

app.post<{ Params: { paneId: string }; Body: { shade?: unknown } }>(
  '/api/agents/:paneId/shade',
  async (req, reply) => {
    // Checked against the runtime list, not the union: a TS type proves nothing
    // about what arrived on the wire.
    const shade = req.body?.shade ?? null;
    if (shade !== null && !(AGENT_SHADES as readonly unknown[]).includes(shade)) {
      return reply.code(400).send({ error: `shade must be null or one of ${AGENT_SHADES.join(', ')}` });
    }
    // A closed agent is a 404 here, not merely a no-op: `row()` answers out of
    // RECENT too, and a shade set on a closed row would tint nothing now and
    // whatever agent inherits its id later.
    if (!board.row(req.params.paneId)?.live) {
      return reply.code(404).send({ error: 'no such agent' });
    }
    board.setShade(req.params.paneId, shade as AgentShade | null);
    return { ok: true, shade };
  },
);

app.post<{ Params: { id: string } }>('/api/workspaces/:id/close', async (req, reply) =>
  act(reply, async () => {
    await herdr.request('workspace.close', { workspace_id: req.params.id });
    board.schedule();
  }),
);

/**
 * The PANE, never its tab. An agent started by another agent — `herdr agent
 * start`, or a split — shares its parent's tab, so `tab.close` took the parent
 * and every sibling with it. `pane.close` on a tab's only pane removes the tab
 * too, so a tab the cockpit's `+` created still goes.
 */
app.post<{ Params: { paneId: string } }>('/api/agents/:paneId/close', async (req, reply) => {
  if (!board.showing(req.params.paneId)) {
    return reply.code(404).send({ error: 'no such agent' });
  }
  return act(reply, async () => {
    await herdr.closePane(req.params.paneId);
    board.schedule();
  });
});

/**
 * The page's switches — see `prefs.ts`. Broadcast rather than only answered, so
 * a toggle flipped in one tab is flipped in every other one too.
 */
app.post('/api/prefs', async (req) => {
  const next = prefs.set(req.body);
  broadcast({ type: 'prefs', prefs: next });
  return next;
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Read once, at start: this is the version RUNNING. An upgrade installed under a
 * live cockpit rewrites the manifest beside it, and reading it per request would
 * report the new version from the old code.
 */
const runningVersion = packageVersion();

/**
 * Facts about this install, read straight off the disk each time. Nothing here
 * is cached or broadcast: none of it changes unless somebody changes it on this
 * screen, and it is read far too rarely to be worth keeping in step.
 */
const settingsView = (): SettingsView => ({
  version: runningVersion,
  rules: { text: rulesText(), isDefault: rulesAreDefault() },
  model: {
    alias: modelDefault(),
    pinned: pinnedAlias(),
    configured: configuredAlias(),
    effort: configuredEffort(),
  },
  checkouts: projects.all(),
  claudeFiles: claudeFiles(),
  herdr: herdrRuleState(),
  permissions: permissionsState(),
  directories: directoriesState(),
  chromeAutoAccept: autoAcceptEnabled(),
});

app.get('/api/settings', async () => settingsView());

/** Blank, or the shipped text, removes the override — see `setRules`. */
app.post<{ Body: { text?: string } }>('/api/settings/rules', async (req, reply) => {
  if (typeof req.body?.text !== 'string') return reply.code(400).send({ error: 'text is required' });
  try {
    setRules(req.body.text);
  } catch (err) {
    // Unlike the caches, this one reports: a rules edit the human believes was
    // saved and was not is the worst possible failure of this screen.
    return reply.code(500).send({ error: `could not save rules: ${(err as Error).message}` });
  }
  return settingsView();
});

/**
 * Blank removes the choice, so agents start with no `--model` and the human's
 * own settings apply — the same reset the rules box makes.
 *
 * Only what the picker offers is accepted. The file itself takes anything
 * `claude` does, a full model id included, but a name that arrives here by any
 * other route would be read on every later start and only ever show up as a
 * start that fails.
 */
app.post<{ Body: { alias?: string } }>('/api/settings/model', async (req, reply) => {
  const alias = req.body?.alias;
  if (typeof alias !== 'string') return reply.code(400).send({ error: 'alias is required' });
  if (alias !== '' && !(MODELS as readonly string[]).includes(alias)) {
    return reply.code(400).send({ error: `model must be blank or one of ${MODELS.join(', ')}` });
  }
  try {
    setModelDefault(alias);
  } catch (err) {
    return reply.code(500).send({ error: `could not save the model: ${(err as Error).message}` });
  }
  return settingsView();
});

/**
 * The machine default itself — `~/.claude/settings.json`'s `model`, which every
 * agent started by hand runs on and which `contextOf` falls back to for a pane
 * whose own claim is gone. Setting it writes that key and holds it there on
 * every later heartbeat, so a `/model` typed in any pane no longer moves it.
 *
 * Settled here as well as on the heartbeat so the view this answers with is
 * already true — reporting a pin the file has not taken yet is the one thing
 * this screen must not do, since the disagreement is what it exists to show.
 *
 * Blank UNPINS rather than clearing the key: the file keeps whatever it holds
 * and is simply no longer defended, which is the state every install starts in.
 * Clearing it would leave the machine with no default at all, which is worse
 * than the drift this fixes.
 *
 * Same gate as the picker above and for a stronger reason — this name is read
 * by agents this process never started, so one `claude` rejects fails starts
 * the cockpit cannot see, in panes it did not open.
 */
app.post<{ Body: { alias?: string } }>('/api/settings/claude-model', async (req, reply) => {
  const alias = req.body?.alias;
  if (typeof alias !== 'string') return reply.code(400).send({ error: 'alias is required' });
  if (alias !== '' && !(MODELS as readonly string[]).includes(alias)) {
    return reply.code(400).send({ error: `model must be blank or one of ${MODELS.join(', ')}` });
  }
  try {
    setPinnedAlias(alias);
    settleSettings();
  } catch (err) {
    return reply.code(500).send({ error: `could not pin the model: ${(err as Error).message}` });
  }
  return settingsView();
});

/**
 * The same store the space editor writes, reached by path instead of by space —
 * this screen is the only place a checkout with no space pointed at it can be
 * revoked.
 */
app.post<{ Body: { path?: string; gitDelegated?: boolean; autoAccept?: boolean } }>(
  '/api/settings/checkouts',
  async (req, reply) => {
    const path = req.body?.path;
    if (typeof path !== 'string') return reply.code(400).send({ error: 'path is required' });
    try {
      if (!setGrant(path, req.body)) {
        return reply.code(400).send({ error: 'gitDelegated or autoAccept is required' });
      }
    } catch (err) {
      return reply.code(500).send({ error: `could not save the grant, so nothing changed: ${(err as Error).message}` });
    }
    return settingsView();
  },
);

/** Harness-owned entries only on the way out — see `setDirectory`. */
app.post<{ Body: { path?: string; allow?: boolean } }>(
  '/api/settings/directories',
  async (req, reply) => {
    const { path, allow } = req.body ?? {};
    if (typeof path !== 'string' || typeof allow !== 'boolean') {
      return reply.code(400).send({ error: 'path and allow are required' });
    }
    let dir = path;
    if (allow) {
      const d = spaceDirOf(path);
      if ('error' in d) return reply.code(400).send(d);
      // Resolved against THIS process's cwd it would name a folder no agent means.
      if (!isAbsolute(d.dir)) return reply.code(400).send({ error: 'an absolute path is required' });
      // User-level, so it covers every session on the machine and the whole
      // tree below — `trustFolder`'s inheritance hazard, behind one click.
      if (!mayTrust(d.dir)) {
        return reply.code(400).send({ error: 'not the home folder or a folder above it' });
      }
      dir = d.dir;
    }
    try {
      setDirectory(dir, allow);
    } catch (err) {
      return reply.code(500).send({ error: `could not write settings: ${(err as Error).message}` });
    }
    return settingsView();
  },
);

app.post<{ Body: { force?: boolean } }>('/api/settings/claude-files', async (req) => {
  installClaudeFiles(req.body?.force === true);
  return settingsView();
});

/**
 * The one setting here that makes the cockpit act on its own, so it is written
 * only by this route and never inferred from anything else.
 */
app.post<{ Body: { enabled?: boolean } }>('/api/settings/chrome', async (req, reply) => {
  if (typeof req.body?.enabled !== 'boolean') {
    return reply.code(400).send({ error: 'enabled is required' });
  }
  try {
    setAutoAccept(req.body.enabled);
  } catch (err) {
    return reply.code(500).send({ error: `could not save the setting: ${(err as Error).message}` });
  }
  return settingsView();
});

/**
 * The only settings write whose answer is not fully visible in the view it
 * returns: `upstream`, `no-remote` and `unavailable` all leave the state exactly
 * as it was, so without the outcome the button reads as broken rather than as
 * having correctly declined to do anything.
 */
app.post<{ Body: { force?: boolean } }>('/api/settings/herdr', async (req) => {
  const { outcome, state } = installHerdrRule(req.body?.force === true);
  return { ...settingsView(), note: herdrRuleNote(outcome, state) };
});

/** Append-only into Claude Code's own settings — see `grantOf`. */
app.post('/api/settings/permissions', async (_req, reply) => {
  try {
    const { outcome, state } = grantPermissions();
    return { ...settingsView(), note: permissionsNote(outcome, state) };
  } catch (err) {
    return reply.code(500).send({ error: `could not write settings: ${(err as Error).message}` });
  }
});

/** How often `checkDue` is asked; the check itself is daily. */
const UPDATE_TICK_MS = 60 * 60_000;

/** Broadcast whatever it found, so every tab's ⚙ and settings line agree. */
async function checkUpdate(): Promise<UpdateView> {
  const update = await checkForUpdate(runningVersion, packageRoot);
  broadcast({ type: 'update', update });
  return update;
}

/** `check` in settings: asks now rather than waiting out the day. */
app.post('/api/update/check', checkUpdate);

let updating = false;

/**
 * Installs the newest version over this one and restarts into it. The version
 * is asked of the registry again here and never taken from the browser: it ends
 * up on a shell command line.
 *
 * What npm wrote is read back off the manifest before anything restarts, so a
 * `.npmrc` registry that answered differently, or an install that landed
 * somewhere else, leaves this cockpit running rather than restarting into the
 * code it already is.
 */
app.post('/api/update', async (_req, reply) => {
  if (!(await updatable(packageRoot))) {
    return reply.code(409).send({
      error: 'this harness is not the global npm install — update its checkout instead (git pull, npm run build)',
    });
  }
  if (updating) return reply.code(409).send({ error: 'an update is already running' });
  updating = true;
  try {
    const latest = await latestVersion();
    if (!isNewer(latest, runningVersion)) throw new Error(`already at ${runningVersion}`);
    await install(latest);
    const landed = packageVersion();
    if (landed !== latest) {
      throw new Error(`npm finished but ${packageRoot} holds ${landed ?? 'no version'}, not ${latest} — not restarting`);
    }
    log(`updated ${runningVersion} → ${latest}`);
    // Not `quit`: that closes the tabs, and these are meant to reconnect to
    // the successor and reload into its page.
    setImmediate(() => shutdown(`update to ${latest}`, () => restartAs(latest)));
    return { ok: true, version: latest };
  } catch (err) {
    updating = false;
    logError('update failed', err);
    return reply.code(500).send({ error: (err as Error).message });
  }
});

/**
 * The new code is at this same path once npm is done, so it is run with this
 * same node — no PATH lookup, no `.cmd` shim, no `cmd.exe`. Called only after
 * the port is closed and the lock released: started any earlier, the successor
 * probes a harness that still answers and defers to it (invariant 15), or binds
 * a port that is still held. `--no-open` because the tabs are already open and
 * reconnecting; an opened one is the pile-up invariant 15 records.
 *
 * Detached, so the terminal this was started from no longer owns it and ctrl-C
 * there ends nothing — which is what the line says.
 */
function restartAs(version: string): void {
  // The successor's stderr is the only account of a start that never got as
  // far as `harness.log`, which a successful start truncates anyway: an import
  // that throws dies before any handler of ours exists.
  let stderr: number | 'ignore' = 'ignore';
  try {
    stderr = openSync(RESTART_LOG, 'w');
  } catch { /* an unwritable home costs the trace, never the restart */ }
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), '--port', String(port), '--no-open'],
    { detached: true, stdio: ['ignore', 'ignore', stderr], windowsHide: true },
  );
  child.unref();
  // A spawn that failed reports it as an `error` event this process exits
  // before hearing; a missing pid is the only trace there is time to read.
  const line = child.pid === undefined
    ? `updated to v${version}, but the restart did not start — run \`harness\` to start it`
    : `updated to v${version}, restarted in the background as pid ${child.pid} — \`harness stop\` ends it`;
  console.log(`[harness] ${line}`);
  log(line);
}

// ---------------------------------------------------------------------------
// The page itself
// ---------------------------------------------------------------------------

/**
 * How a starting harness tells whether the thing already holding a port is
 * another harness or an unrelated server. Deliberately says nothing about the
 * agents: it is answered before any caller has been identified, and on a port
 * any page in the browser can reach.
 */
app.get(HEALTH_PATH, async () => ({
  harness: true,
  pid: process.pid,
  // The two facts a second invocation needs to decide whether to open a browser,
  // and the reason it stopped opening one onto a JSON 404: whether this process
  // serves the page at all, and whether anyone is already looking at it.
  page: built,
  viewers: clients.size,
} satisfies Health));

/**
 * The built page, beside this file in `dist/`. Its absence is the ordinary
 * development case rather than an error — Vite is serving the page then, and
 * this process is only the API it proxies to.
 *
 * `@fastify/static` rather than a hand-rolled file route: it resolves paths
 * against the root instead of trusting the URL, and traversal out of a served
 * directory is precisely the bug this codebase cannot afford, on a server with
 * no auth whose other routes type into live terminals.
 */
const webRoot = fileURLToPath(new URL('./web/', import.meta.url));
const built = existsSync(join(webRoot, 'index.html'));
if (built) {
  await app.register(fastifyStatic, { root: webRoot });
} else {
  /**
   * What a browser lands on when it reaches the API port in development, where
   * there is no page here to serve. Fastify's own answer —
   * `{"message":"Route GET:/ not found"}` — is accurate and tells the person
   * reading it nothing, and tabs onto it accumulated faster than anyone would
   * close them. They are the reason this exists: a stale one now explains
   * itself on reload instead of being another thing to identify.
   *
   * Only `/`. Every other unmatched path keeps the JSON 404, which is the right
   * answer for the API this actually is.
   */
  app.get('/', async (_req, reply) =>
    reply.type('text/html').send(
      `<!doctype html><meta charset="utf-8"><title>harness — api</title>`
      + `<body style="font:14px/1.6 ui-monospace,monospace;margin:3rem auto;max-width:32rem;padding:0 1rem">`
      + `<p>This port is the harness <b>API</b>. It serves no page: nothing has been built here,`
      + ` so the cockpit is the one Vite serves.</p>`
      + `<p><a href="${urlFor(DEV_PAGE_PORT)}">${urlFor(DEV_PAGE_PORT)}</a> — up whenever <code>npm run dev</code> is.</p>`
      + `<p>Building (<code>npm run build</code>) puts the page on this port instead.</p>`,
    ));
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

const wss = new WebSocketServer({ noServer: true });

wss.on('connection', (ws: WebSocket) => {
  clients.add(ws);
  const hello: ServerEvent = {
    type: 'hello',
    workspaces: board.workspaceRows(),
    agents: board.agents(),
    recent: board.recent(),
    archive: archive.view(),
    herdrConnected: herdr.connected,
    version: runningVersion,
    prefs: prefs.get(),
    update: lastCheck(),
  };
  ws.send(JSON.stringify(hello));
  // `hello` carries only whether Herdr is up; anything to SAY about it — down,
  // or up and speaking an unverified protocol — follows as its own event, so a
  // tab opened later hears it too.
  if (!herdr.connected || herdr.warning) {
    ws.send(JSON.stringify({
      type: 'herdr',
      connected: herdr.connected,
      ...(herdrError ? { error: herdrError } : {}),
      ...(herdr.warning ? { warning: herdr.warning } : {}),
    } satisfies ServerEvent));
  }
  ws.on('close', () => clients.delete(ws));
});

await app.ready();
app.server.on('upgrade', (req, socket, head) => {
  // The `onRequest` hook never runs for an upgrade — it is not a route — so the
  // check is repeated here rather than assumed. This is the socket that leaked
  // the board to any open tab.
  if (req.url !== WS_PATH || !admits(req.headers.host, req.headers.origin)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const port = values.port !== undefined ? Number(values.port) : Number(process.env.PORT ?? DEFAULT_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`[harness] not a port: ${values.port ?? process.env.PORT}`);
  process.exit(1);
}

/**
 * The mutex, and it runs before the bind rather than being it — a `--port` that
 * can move makes binding lock nothing, and two live cockpits mean the newer one
 * silently starves the older of Herdr's event stream forever (invariant 2).
 *
 * A second invocation is treated as "show me the harness", not as an error:
 * that is what someone typing the command twice actually wants.
 */
const existing = await running();
if (existing) {
  console.log(`[harness] already running at ${urlFor(existing.port)} (pid ${existing.pid})`);
  // Which tab to open is the whole question here, and the old answer — this
  // port, always — was wrong twice over. A dev instance serves no page, so that
  // tab was a JSON 404, one more of them per invocation until the browser was
  // full of them. And a cockpit that is already on screen does not need a
  // second copy: `open` gives you a new tab rather than the one you have.
  //
  // `shouldOpen` is the whole decision and it is deliberately conservative —
  // read it before touching this, because the failure it prevents is the tabs
  // piling up, and every previous attempt at it also looked correct.
  if (!shouldOpen(existing) || values['no-open']) {
    const tabs = existing.viewers === 1 ? 'a browser tab' : `${existing.viewers} browser tabs`;
    console.log(existing.viewers > 0
      ? `[harness] already open in ${tabs}`
      : `[harness] open ${(await pageOf(existing)) ?? urlFor(existing.port)} to see it`);
  } else {
    openBrowser(urlFor(existing.port));
  }
  process.exit(0);
}

try {
  await app.listen({ host: BIND_HOST, port });
} catch (err) {
  if ((err as { code?: string }).code === 'EADDRINUSE') {
    // Not another harness: the probe above already established that. Saying so
    // is the point — the old message blamed an instance that was not there and
    // sent people hunting for it.
    console.error(`[harness] port ${port} is held by something else, and it is not a harness.`);
    console.error(`[harness] try: harness --port ${port + 1}`);
    process.exit(1);
  }
  throw err;
}

if (!claim(port)) {
  console.warn('[harness] could not write ~/.harness/harness.lock — a second instance will go undetected');
  log('could not write the lockfile — a second instance will go undetected');
}

// Opened after the bind, so the file describes a cockpit that is actually up
// and a failed start leaves the previous run's log intact to explain itself.
logStart({
  harness: runningVersion ?? 'unknown',
  node: process.versions.node,
  platform: process.platform,
  port,
  built,
});

// Before the stream, so the guidance is the first thing on screen rather than
// buried under a retry loop. Never fatal: see `Herdr.preflight`.
for (const note of await herdr.preflight()) {
  console.warn(`[harness] ${note}`);
  // Preflight is the one diagnostic that scrolls away: it prints once at start
  // and a cockpit left open for days has long since lost it.
  log(`preflight: ${note}`);
}
log(`herdr server ${herdr.serverVersion ?? 'unknown'}`);

herdr.start();
// Independent of the stream on purpose: the board must keep telling the truth
// even when Herdr has handed our pushes to a newer subscriber.
board.start();

void checkUpdate();
setInterval(() => { if (checkDue()) void checkUpdate(); }, UPDATE_TICK_MS).unref();

const url = urlFor(port);
const v = runningVersion ? `v${runningVersion} ` : '';
if (built) {
  console.log(`[harness] ${v}${url}`);
  if (!values['no-open']) openBrowser(url);
} else {
  console.log(`[harness] ${v}api on ${url} — no build here, so run Vite for the page`);
}

/**
 * Long enough for one `pane.close` over a unix socket, which is milliseconds,
 * and short enough that ctrl-C never feels like a hang. Herdr going quiet
 * mid-request must cost the tidy-up, never the exit.
 */
const CLEANUP_MS = 2_000;

/**
 * How long `app.close()` may wait on connections before they are cut. The lock
 * is already released by then, so a close that never resolved used to mean no
 * restart and no harness, with nothing on screen to say so. The port itself is
 * free the moment `close` is called; only the stragglers are waited on.
 */
const CLOSE_MS = 3_000;

/** Where a restarted harness's stderr goes — see `restartAs`. */
const RESTART_LOG = join(homedir(), '.harness', 'restart.log');

let shuttingDown = false;

/**
 * The one way out, whether it came from ctrl-C, `harness stop` (which sends
 * SIGTERM) or the ⏻ in the page. Agents are Herdr's and keep running; what ends
 * here is the cockpit watching them.
 *
 * The usage agent and an in-flight ping are the panes here that are purely
 * ours — no conversation, no work, nothing a human would go back to — so they
 * close with the cockpit rather than outliving it. Asides and run forks
 * deliberately do not: each holds an exchange the human opened, and one is found
 * again by name when the harness comes back.
 * A pending login pane is aside-shaped for the same reason and is likewise left
 * alone: it may be half-finished in the browser, and closing it would leave
 * somebody logged out of everything with the way back gone.
 */
function shutdown(cause: string, then?: () => void): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down on ${cause}`);
  release();
  // `app.close()` waits on requests in flight, and an open dialog is one.
  cancelPick();
  void Promise.race([
    Promise.all([
      usage.close().catch(() => {}), ping.close().catch(() => {}), summaries.close().catch(() => {}),
    ]),
    new Promise((r) => setTimeout(r, CLEANUP_MS)),
  ]).then(() => {
    herdr.stop();
    // An upgraded socket is not a connection `app.close()` can end, and it
    // waits on it: measured, with one tab connected it never resolved. Tabs
    // told `quit` close themselves first, which is why the ⏻ never hit it.
    for (const c of clients) c.terminate();
    const closed = app.close();
    const cut = setTimeout(() => app.server.closeAllConnections(), CLOSE_MS);
    void closed.then(() => {
      clearTimeout(cut);
      try {
        then?.();
      } catch (err) {
        logError(`after shutting down on ${cause}`, err);
      } finally {
        process.exit(0);
      }
    });
  });
}

// SIGHUP is the console window or terminal pane closing — on Windows Node maps
// the console's close event to it — and without a handler the process dies with
// the lockfile left behind and nothing in the log.
// Wrapped because a listener is called with the signal NUMBER second, which
// would land in `then` and be called.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => shutdown(signal));

/**
 * A crash went only to the stderr of whatever window started the cockpit, which
 * is usually gone by the time anyone asks why it died. Measured: a harness that
 * vanished mid-session left a log ending at `herdr connected` and a lockfile
 * naming a pid already reused by another process. Recording it here is the whole
 * point of `harness.log`; the exit code is Node's own for an uncaught exception,
 * and with this handler an unhandled rejection arrives here too.
 */
process.on('uncaughtException', (err) => {
  log(`crashed: ${err.stack ?? err.message}`);
  console.error(err);
  release();
  process.exit(1);
});
process.on('exit', (code) => log(`exited with code ${code}`));
