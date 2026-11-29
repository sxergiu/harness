import { basename } from 'node:path';
import {
  STATUS_ORDER, type AgentRow, type AgentShade, type ForkRef, type WorkspaceRow,
} from '@harness/shared';
import type { Archive } from './archive.js';
import { ASIDE_FORK, ASIDE_PREFIX, RUN_FORK, asideName } from './aside.js';
import { answerChromeDialog, forgetPane as forgetChromeDialog } from './chrome.js';
import { configuredBaseUrl, settleSettings } from './claudeFiles.js';
import { touchedPaths } from './diff.js';
import { asStatus, type Herdr, type PaneInfo } from './herdr.js';
import type { History } from './history.js';
import { notify, type Notification } from './notify.js';
import { PING_AGENT } from './ping.js';
import type { PrefsStore } from './prefs.js';
import type { Projects } from './projects.js';
import type { Shades } from './shades.js';
import { SUMMARY_AGENT } from './summary.js';
import {
  Transcripts, activityOf, aliasDisproven, assignmentOf, contextOf, effortDisproven, effortOf, errorOf, goalOf, modelOf, todoOf, transcriptPathFor, viaProxy, type Entry,
} from './transcript.js';
import { USAGE_AGENT } from './usage.js';

/**
 * The join. Herdr owns identity and status; the transcripts own content. Rather
 * than maintain incremental state from pushes, any push triggers a debounced
 * full resync from `session.snapshot` — the session is a handful of panes, and
 * one code path that always produces the whole truth beats a dozen that each
 * produce part of it.
 */

const DEBOUNCE_MS = 120;

/**
 * The board also resyncs on its own, because the push stream cannot be trusted
 * to still be ours: Herdr delivers pushes only to the NEWEST subscriber, so
 * anything else that subscribes silently and permanently starves us while the
 * socket stays open and connected (see `herdr.ts`). Without this the board
 * simply freezes on whatever it last knew, which reads as agents stuck in a
 * state they left minutes ago.
 *
 * It is the same code path as a push — schedule, debounce, one snapshot — so
 * this only bounds staleness; it does not add a second way for rows to change.
 * A snapshot is ~110ms and 16KB, and transcripts are tailed incrementally.
 */
const HEARTBEAT_MS = 3000;

/** Herdr's default title. Naming an agent after it would tell you nothing. */
const GENERIC_TITLE = /^claude code$/i;

/**
 * How long a launch may stay pending before its pane is a stalled row. Past the
 * 20s `launchAgent` waits, and far past the ~3.2s a real one takes, so a start
 * in progress never flashes up as one.
 */
const STALLED_AFTER_MS = 30_000;

/**
 * What a pane was asked to run — a model alias or an effort level — and when it
 * was asked. The pair, because the value on its own cannot be checked against
 * anything. See `switchedTo`, and `settleClaims` for what answers one.
 */
interface Claim {
  value: string;
  at: number;
}

export class Board {
  private rows = new Map<string, AgentRow>();
  private workspaces: WorkspaceRow[] = [];
  private transcripts = new Transcripts();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** A snapshot is outstanding — see `schedule`, which drops rather than queues. */
  private inFlight = false;
  /**
   * paneId → the name WE last set. Anything else on a pane was named by the
   * human, and is never overwritten.
   */
  private namedAs = new Map<string, string>();
  /**
   * Every name Herdr holds, off the last snapshot — instruments and stalled
   * launches included, neither of which is a row, and either of which refuses
   * a start that reuses its name ("agent name … is already used").
   */
  private herdrNames = new Set<string>();
  /**
   * paneId → when we first saw its launch pending. Our clock, like
   * `stateSince`: Herdr says only that it is pending, never since when, so a
   * restart restarts the count.
   */
  private pendingSince = new Map<string, number>();
  private started = false;
  /**
   * workspace id → the directory its agents are started in. SEEDED ONCE from
   * the space's panes (`seedCwd`) and pinned from then on, so the only thing
   * that ever moves it is the human.
   *
   * Re-reading it every resync is what this replaced, and it was a live bug: a
   * space labelled `e-avize-site` held two agents in `repos/e-avize` and one
   * stray shell plus one agent in `repos/claude-harness`, the mode came out 2–2
   * and Herdr's listing order broke the tie for the wrong repo. Starting an
   * agent there then launched it in that repo, which made it 3–2 and pinned the
   * space to it for good — the vote reinforcing its own mistake.
   *
   * Deliberately not persisted: a workspace id only means anything inside one
   * Herdr session, and Herdr recycles them — a dir remembered across restarts
   * could start an agent in the wrong repo. A restart re-seeds instead.
   */
  private dirs = new Map<string, string>();
  /**
   * Parents we have ever seen a fork on, so one that is gone leaves a trace
   * rather than nothing: "had a fork, dropped it" and "never had one" are
   * different facts about an agent. Not persisted, and legitimately empty after
   * a restart in the same way `stateSince` is unknown after one.
   */
  private forked = new Set<string>();
  /**
   * paneId → every fork seen on this agent's current session, oldest first, by
   * the session each runs under. The one pane-keyed fact that is MEANT to reach
   * RECENT: it is set on the row in `resync`, which is where `history.remember`
   * reads from, so a closed row keeps the way back to its forks' transcripts.
   * Dropped with the pane and on `/clear` like `forked`, and empty after a
   * restart until the next heartbeat sees the forks again by name.
   */
  private forkSessions = new Map<string, ForkRef[]>();
  /**
   * paneId → the slot it is held at within its own space. The lock is on the
   * AGENT, so locking one says nothing about the others: they keep the attention
   * sort among themselves and flow around it.
   *
   * A slot rather than a sequence per space, because there is no such thing here
   * as a space that has been ordered — only agents that have been placed.
   */
  private locks = new Map<string, number>();
  /**
   * paneId → the alias it was switched to from its header, which is the only
   * record that this agent is not on the machine default: the switch used to
   * leave one in `~/.claude/settings.json` and no longer does, since that file
   * is put back afterwards (`hold`). The header reads it as the model the pane is
   * running, and `contextOf` reads it for the window the transcript cannot name.
   *
   * WITH THE TIME IT WAS ASKED, which is what makes it falsifiable: a refused
   * alias, or a `/model` the human types in the pane, leaves this saying
   * something the agent stopped doing, and only a request in a turn opened after
   * the ask can show that (`aliasDisproven`). Disproven, it is deleted rather than
   * flagged — there is nothing left to say about a claim the agent has answered.
   *
   * In memory and dropped with the pane, because Herdr recycles pane ids. After
   * a restart the meter falls back to the machine default and the peak-widening
   * recovers the rest, which is the safe direction: 200k over-reports how full
   * a session is rather than hiding it.
   */
  private switchedTo = new Map<string, Claim>();

  /**
   * paneId → the `--model` this cockpit actually started that pane with.
   *
   * `~/.harness/model` is a claim about agents WE start and says nothing about
   * one started by hand, so reading it straight off the file and applying it to
   * every row granted a 1M window to agents that never got the flag — the
   * unsafe direction, since it hides that a session is nearly full. Recorded at
   * the launch that passed it, it stops being a claim about the machine and
   * becomes a fact about the pane, which is what `contextOf` needs.
   *
   * Only set where an alias was really passed: with no choice stored there is
   * no flag (`argsFor`), and the agent inherits the settings file like any
   * other — so an absent entry must fall through to it rather than record null
   * and mean something.
   *
   * In memory and dropped with the pane, exactly as `switchedTo` is and for the
   * same reason, and falsified the same way: what the flag said at launch is not
   * what the session runs once somebody types `/model` in the pane. After a
   * restart the meter falls back to the machine default and the peak-widening
   * recovers the rest.
   */
  private startedBy = new Map<string, Claim>();

  /**
   * paneId → the effort level it was switched to from its header, on the same
   * terms as `switchedTo` above: a claim with the time it was made, reported as
   * the level in force until one of the pane's own requests contradicts it
   * (`effortDisproven`).
   *
   * It exists for the reason the alias does — a `/effort` at a busy agent queues
   * behind the whole turn, so without this a click moved nothing on screen until
   * the agent next worked. There is no launch twin: no `--effort` is passed, so
   * the settings file is all there is to say about a level nobody switched, and
   * that is a claim about every agent rather than this one.
   *
   * It is answered MORE often than an alias is, which is the point rather than a
   * cost: Claude Code caps the level at the model's ceiling, so an `xhigh` asked
   * of a model that stops at `high` stands for one request and is then replaced
   * by what actually ran.
   *
   * In memory and dropped with the pane, exactly as the other two are.
   */
  private effortSwitchedTo = new Map<string, Claim>();

  constructor(
    private readonly herdr: Herdr,
    private readonly history: History,
    private readonly projects: Projects,
    /** Each row's hand-set tint. Applied in `agents()` — see the note there. */
    private readonly shades: Shades,
    /**
     * Kept conversations, answered by `row()` after the live and RECENT ones —
     * which is all every tab's route needs, since each reads off the row's
     * transcript path and an archived row's is the copy. Never in `this.rows`,
     * so never in the contention join.
     */
    private readonly archive: Archive,
    /** Read per notification, so the sound switch applies from the next one. */
    private readonly prefs: PrefsStore,
    private readonly onChange: () => void,
    /**
     * The session on this pane is over — the pane closed, or `/clear` started a
     * different one on it. The board itself needs neither: it drops the row or
     * re-resolves the transcript. This is for whatever ELSE was keyed on that
     * session and cannot outlive it.
     */
    private readonly onSessionGone: (paneId: string) => void,
  ) {}

  /**
   * Begins the heartbeat and takes a first reading. Unref'd so it never holds
   * the process open on shutdown.
   */
  start(): void {
    this.schedule();
    setInterval(() => this.schedule(), HEARTBEAT_MS).unref();
  }

  /**
   * Coalesces a burst of pushes into one snapshot read.
   *
   * A resync already in flight wins, and the new one is DROPPED rather than
   * queued. Two passes overlap only when a snapshot outlives the heartbeat — the
   * request timeout is 10s against a 3s beat — and when they did, both read the
   * same unmutated `rows` as their `prev`, so both saw the same transition and
   * both announced it: two desktop alerts, two sounds and two Herdr toasts for
   * one agent going blocked.
   *
   * Dropping costs nothing this file does not already accept. The heartbeat is
   * unconditional, so the board converges within one beat of the slow snapshot
   * landing — which is invariant 6's own position that losing a push costs
   * freshness rather than correctness, applied to the one case where the push
   * was ours all along.
   */
  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.inFlight) return;
      this.inFlight = true;
      void this.resync().finally(() => { this.inFlight = false; });
    }, DEBOUNCE_MS);
  }

  /**
   * Board order, and the sole author of it: agents locked to a slot are held
   * there, everything else stays in attention order around them.
   *
   * The shade and the lock are applied HERE rather than in `resync`, and that is
   * load-bearing: `history.remember` writes a row straight out of `this.rows` to
   * disk, so either held on the row would persist against a pane id Herdr
   * recycles and come back on whatever agent inherits it. Kept off the row,
   * RECENT carries neither by construction and `history.ts` needs to know
   * nothing about any of this. The shade does persist, but in `shades.json`,
   * which only ever tints a live row.
   */
  agents(): AgentRow[] {
    return arrange([...this.rows.values()].sort(compare), this.locks).map((row) => {
      const shade = this.shades.get(row.paneId);
      const locked = this.locks.has(row.paneId);
      const alias = this.aliasFor(row.paneId);
      // An unrefuted ask outranks the last request, which is the older of the
      // two facts. Resolved here rather than carried beside the measurement the
      // way `alias` is, because the two speak one vocabulary: `high` is `high`
      // whichever of them said it, so a second field would only give the browser
      // something to disagree with itself about.
      const effort = this.effortFor(row.paneId) ?? row.effort;
      // `live` excludes a stalled launch, which is pending for good.
      const launching = row.live && this.pendingSince.has(row.paneId);
      return shade === null && !locked && alias === null && effort === row.effort && !launching
        ? row
        : { ...row, shade, locked, alias, effort, launching };
    });
  }

  /**
   * What this pane is running, as far as anything here was told: the switch it
   * was sent, else the `--model` we started it with, else nothing — an agent
   * started by hand, about which only the settings file speaks and only about
   * every agent at once.
   *
   * One expression with two readers, the header's label and `contextOf`'s window,
   * because they are two readings of one fact: a name and a window that resolved
   * the chain differently would disagree on screen about the same switch, which
   * is the shape of the bug that put this here.
   *
   * Only ever an UNREFUTED claim, which is what lets the header state it as the
   * current model rather than as something that was once asked for — see
   * `settleClaims`, which runs first on every resync.
   */
  private aliasFor(paneId: string): string | null {
    return (this.switchedTo.get(paneId) ?? this.startedBy.get(paneId))?.value ?? null;
  }

  /**
   * What this pane is running AT, as far as anything here was told: the level it
   * was switched to, else nothing — which leaves the transcript to answer, as it
   * did before there was anything to ask.
   *
   * One entry rather than the alias's chain, because no start passes an
   * `--effort`; and unrefuted for the alias's reason, so that what it says is
   * the level in force rather than one that was once chosen.
   */
  private effortFor(paneId: string): string | null {
    return this.effortSwitchedTo.get(paneId)?.value ?? null;
  }

  /**
   * Drops what this pane's own requests have contradicted, so that what is left
   * describes now.
   *
   * Both maps hold what the pane was ASKED to run, and an ask is not an outcome:
   * an alias the account lacks is refused in the pane with the agent carrying on
   * unchanged, and a `/model` the human types there moves the session without
   * telling this process anything. Either leaves a claim that would otherwise be
   * reported as the current model for the life of the pane.
   *
   * The switch is settled against the SWITCH, and the launch against the launch,
   * rather than both against whichever won the chain: a disproven switch must
   * uncover the `--model` the pane still carries, and settling only the winner
   * would leave the loser underneath it untested and make it the answer.
   *
   * The level is settled by its own rule (`effortDisproven`) and not by the
   * model's: a cap the CLI applies answers an ask as surely as a refusal does,
   * and a model with no level records none, so absence is evidence here where it
   * is silence there.
   */
  private settleClaims(paneId: string, entries: Entry[]): void {
    for (const map of [this.switchedTo, this.startedBy]) {
      const claim = map.get(paneId);
      if (claim && aliasDisproven(entries, claim.value, claim.at)) map.delete(paneId);
    }
    const level = this.effortSwitchedTo.get(paneId);
    if (level && effortDisproven(entries, level.value, level.at)) {
      this.effortSwitchedTo.delete(paneId);
    }
  }

  /**
   * Less whatever is on the board under the same pane id — a dormant pane's
   * conversation was remembered when it vanished, and the browser keys rows on
   * pane id, so showing both would put one conversation in two places.
   */
  recent(): AgentRow[] {
    return this.history.all().filter((r) => !this.rows.has(r.paneId));
  }

  workspaceRows(): WorkspaceRow[] {
    return this.workspaces;
  }

  row(paneId: string): AgentRow | undefined {
    return this.rows.get(paneId) ?? this.history.all().find((r) => r.paneId === paneId) ?? this.archive.row(paneId);
  }

  /** On the board now — never a RECENT row, whose pane id Herdr may have handed on. */
  showing(paneId: string): boolean {
    return this.rows.has(paneId);
  }

  /**
   * Notes each of this parent's forks under the session it runs, once. The same
   * fork is in every heartbeat, so a uuid already listed is skipped; a refork
   * is a new agent with a new uuid and is appended. The session lands on the
   * fork's pane ~1.4s after its start, so a fork is recorded by the heartbeat
   * after the one that saw it launch.
   */
  private recordForks(paneId: string, forks: Map<string, PaneInfo>): void {
    for (const [kind, fork] of [['aside', ASIDE_FORK], ['run', RUN_FORK]] as const) {
      const sessionUuid = forks.get(asideName(paneId, fork.suffix))?.agent_session?.value;
      if (!sessionUuid) continue;
      const list = this.forkSessions.get(paneId) ?? [];
      if (list.some((f) => f.sessionUuid === sessionUuid)) continue;
      this.forkSessions.set(paneId, [...list, { kind, sessionUuid }]);
    }
  }

  workspace(id: string): WorkspaceRow | undefined {
    return this.workspaces.find((w) => w.id === id);
  }

  /**
   * Overrides the directory new agents in this space are started in.
   *
   * The grant is re-read here rather than left to the next resync, because
   * pointing a space at a delegated checkout changes what its agents will be
   * told — and a row that says otherwise for a heartbeat is saying the wrong
   * thing about permission to push.
   */
  setSpaceDir(id: string, dir: string): void {
    this.dirs.set(id, dir);
    const w = this.workspace(id);
    if (w) {
      w.dir = dir;
      const grant = this.projects.grantOf(dir);
      w.gitDelegated = grant.gitDelegated;
      w.autoAccept = grant.autoAccept;
    }
    this.onChange();
  }

  /**
   * Holds one agent at a slot in its space, or releases it with `null`.
   *
   * Deleted before it is set even when it is already there, because the map's
   * insertion order is what `place` reads as recency: re-locking with `set`
   * alone leaves the key where it was, and the newest lock would then lose a
   * contested slot to the agent already holding it — a drag that visibly does
   * nothing.
   */
  lock(paneId: string, index: number | null): void {
    this.locks.delete(paneId);
    if (index !== null) this.locks.set(paneId, index);
    this.onChange();
  }

  /**
   * Releases every agent in one space, which is what the header's ⇅ does — a
   * lock is otherwise only visible on the row that has one, and resorting is the
   * one thing you want when the arrangement has stopped being useful.
   */
  unlockSpace(workspaceId: string): void {
    for (const row of this.rows.values()) {
      if (row.workspaceId === workspaceId) this.locks.delete(row.paneId);
    }
    this.onChange();
  }

  /**
   * Records what one agent was switched to, and broadcasts — the row carries the
   * alias now (`AgentRow.alias`), and this is the whole of what the header has to
   * say that a switch was asked for. `agents()` reads it off the map on the way
   * out, so the cached rows a broadcast sends already hold it and no snapshot is
   * needed for the click to land on screen.
   */
  switched(paneId: string, alias: string): void {
    this.switchedTo.set(paneId, { value: alias, at: Date.now() });
    this.onChange();
  }

  /** The same record, and the same broadcast, for a level. */
  switchedEffort(paneId: string, level: string): void {
    this.effortSwitchedTo.set(paneId, { value: level, at: Date.now() });
    this.onChange();
  }

  /**
   * Records the `--model` a start passed, for the same reason and with the same
   * silence as `switched`. Called only by the route that launched the pane,
   * which is the one place that knows the flag went with it.
   */
  startedOn(paneId: string, alias: string): void {
    this.startedBy.set(paneId, { value: alias, at: Date.now() });
  }

  /** Tints one row, or clears it with `null`. */
  setShade(paneId: string, shade: AgentShade | null): void {
    this.shades.set(paneId, shade);
    this.onChange();
  }

  /**
   * A name Herdr will accept that no live agent already holds. Starting is
   * meant to be one click, so the name is derived rather than asked for; the
   * space label is the one thing that describes the work at that point.
   *
   * `forPane` is a dormant pane being resumed, whose own row is not a rival
   * for the name it already goes by.
   */
  nextAgentName(label: string | null, forPane?: string): string {
    const base = deriveName(label) ?? 'agent';
    // Rows as well, for the dormant ones: their names come from RECENT and
    // Herdr does not hold them.
    const rows = [...this.rows.values()].filter((r) => r.paneId !== forPane);
    const taken = new Set([...this.herdrNames, ...rows.map((r) => r.name)]);
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base.slice(0, 29)}-${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /** Parsed transcript for one agent, or empty when there is no transcript. */
  entries(paneId: string): Entry[] {
    const row = this.row(paneId);
    if (!row?.transcriptPath) return [];
    return this.transcripts.entries(row.transcriptPath);
  }

  /**
   * path → other live agents that also wrote it, for per-file diff warnings.
   * Both sides are filtered by `contends`, exactly as the board rows are.
   */
  contention(paneId: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const me = this.row(paneId);
    if (!me || !contends(me)) return out;
    const mine = new Set(touchedPaths(this.entries(paneId)));
    if (mine.size === 0) return out;
    for (const row of this.rows.values()) {
      if (row.paneId === paneId || !contends(row)) continue;
      for (const p of touchedPaths(this.entries(row.paneId))) {
        if (mine.has(p)) out.set(p, [...(out.get(p) ?? []), row.name]);
      }
    }
    return out;
  }

  private async resync(): Promise<void> {
    let panes: PaneInfo[];
    let workspaces: WorkspaceRow[];
    let names: Map<string, string>;
    let tabLabels: Map<string, string | null>;
    const now = Date.now();
    try {
      const snap = await this.herdr.snapshot();
      panes = snap.panes;
      tabLabels = new Map((snap.tabs ?? []).map((t) => [t.tab_id, t.label]));
      names = new Map(
        (snap.agents ?? [])
          .filter((a): a is { pane_id: string; name: string } => typeof a.name === 'string')
          .map((a) => [a.pane_id, a.name]),
      );
      this.herdrNames = new Set(names.values());
      const pending = new Set((snap.agents ?? []).filter((a) => a.launch_pending).map((a) => a.pane_id));
      for (const id of this.pendingSince.keys()) {
        if (!pending.has(id)) this.pendingSince.delete(id);
      }
      for (const id of pending) {
        if (!this.pendingSince.has(id)) this.pendingSince.set(id, now);
      }
      // Herdr recycles workspace ids exactly as it recycles pane ids, so a dir
      // kept past the space it describes would hand a brand-new space another
      // repo's root — this bug by the other door.
      const live = new Set(snap.workspaces.map((w) => w.workspace_id));
      for (const id of this.dirs.keys()) {
        if (!live.has(id)) this.dirs.delete(id);
      }

      workspaces = snap.workspaces.map((w) => {
        const dir = this.spaceDir(w.workspace_id, panes, names);
        return {
          id: w.workspace_id,
          label: w.label,
          number: w.number,
          agentCount: 0,
          focused: w.focused,
          dir,
          ...(dir === null ? { gitDelegated: false, autoAccept: false } : this.projects.grantOf(dir)),
        };
      });
    } catch {
      return; // disconnected; the reconnect will resync
    }

    // A pass of its own because a fork's pane may be iterated either side of
    // its parent's, and the loop below skips it as an instrument regardless.
    const forks = forkPanes(panes, names);

    // Where a per-agent switch gets undone, and where a pinned machine default
    // is put back. On this heartbeat rather than a timer of its own, because a
    // `/model` queued behind a long turn lands at no time anybody can predict —
    // see `settleHolds`, and `settlePin` for why the second needs no waiting.
    settleSettings();

    const used = new Set<string>();
    const draft: Array<{ row: AgentRow; paths: string[] }> = [];

    for (const p of panes) {
      const tabLabel = tabLabels.get(p.tab_id);
      const dormant = p.agent ? null : dormantSession(p, tabLabel);
      const stalled = dormant === null && launchStalled(p, this.pendingSince.get(p.pane_id), now);
      if (!p.agent && dormant === null && !stalled) continue;
      // Before `syncName` below, and it has to be: that renames an agent to
      // track its terminal title, and an instrument renamed off its own name
      // can never be found again.
      if (isInstrument(names.get(p.pane_id))) continue;

      const prev = this.rows.get(p.pane_id);
      const status = dormant || stalled ? 'unknown' : asStatus(p.agent_status);
      const sessionUuid = p.agent_session?.value ?? null;
      // `/clear` keeps the pane and starts a new session on it. The row simply
      // re-resolves, but anything forked off the OLD session is now answering
      // out of a conversation that no longer exists.
      if (prev && prev.sessionUuid !== null && prev.sessionUuid !== sessionUuid) {
        this.onSessionGone(p.pane_id);
        // A fork of the old session compares against the new transcript as two
        // unrelated conversations, so a record of it is one the tab could never
        // show. The list is per session, as the uuid it is keyed on is.
        this.forkSessions.delete(p.pane_id);
      }
      // Re-resolved every time: the session id changes on /clear, and the
      // transcript can be pruned out from under us.
      const transcriptPath = sessionUuid ? transcriptPathFor(p.cwd, sessionUuid) : null;
      const entries = transcriptPath ? this.transcripts.entries(transcriptPath) : [];
      // Before anything reads an alias off this pane, in either of the two places
      // that do.
      this.settleClaims(p.pane_id, entries);
      const paths = touchedPaths(entries);
      // Counted twice, over the whole session and over the tail: the first is
      // the changelist, the second is what this assignment is answerable for.
      const assignment = assignmentOf(entries);

      const existing = names.get(p.pane_id);
      // Adopt whatever name a pane already has the FIRST time we see it —
      // `namedAs` does not survive a restart, and without this every name would
      // freeze permanently after one. Adopting here rather than at rename time
      // means a rename you make later always reads as yours and is left alone.
      if (existing !== undefined && !this.namedAs.has(p.pane_id)) {
        this.namedAs.set(p.pane_id, existing);
      }
      const desired = uniqueName(deriveName(p.terminal_title_stripped), used);
      // A dormant pane has no agent and so no Herdr name. The name it went by is
      // in RECENT, matched on the session as well because Herdr recycles pane
      // ids; failing that, the tab a cockpit start labelled with it.
      const name = dormant
        ? uniqueName(this.history.all().find((r) => r.paneId === p.pane_id && r.sessionUuid === dormant)?.name
            ?? deriveName(tabLabel), used) ?? 'claude'
        : existing ?? desired ?? p.agent ?? 'claude';
      used.add(name);

      // The fork's Herdr status, and its session. Named after this pane, so a
      // harness restart finds it again exactly as the panel does.
      const forkPane = forks.get(asideName(p.pane_id));
      const fork = forkPane === undefined ? undefined : asStatus(forkPane.agent_status);
      if (fork !== undefined) this.forked.add(p.pane_id);
      this.recordForks(p.pane_id, forks);

      const changed = prev !== undefined && prev.status !== status;
      const row: AgentRow = {
        paneId: p.pane_id,
        workspaceId: p.workspace_id,
        name,
        status,
        cwd: p.cwd,
        repo: basename(p.cwd) || p.cwd,
        sessionUuid,
        transcriptPath,
        // Herdr exposes only a counter, so the clock has to be ours. Unknown
        // until the first transition we actually observe.
        stateSince: changed || !prev ? new Date().toISOString() : prev.stateSince,
        title: p.terminal_title_stripped ?? null,
        activity: activityOf(entries, p.cwd),
        todo: todoOf(entries),
        goal: goalOf(entries),
        assignment: assignment && {
          kind: assignment.kind,
          text: assignment.text,
          filesSince: touchedPaths(entries.slice(assignment.at)).length,
        },
        error: viaProxy(errorOf(entries), configuredBaseUrl()),
        model: modelOf(entries),
        effort: effortOf(entries),
        // Most specific fact about THIS pane first, else the machine default —
        // see `aliasFor`. Neither known leaves `contextOf` to the settings file,
        // which is all there is to say about an agent somebody started by hand.
        context: contextOf(entries, this.aliasFor(p.pane_id)),
        fileCount: paths.length,
        contendedWith: [],
        aside: fork ?? (this.forked.has(p.pane_id) ? 'cleared' : null),
        // Set HERE and not in `agents()`, the one of the pane-keyed facts that
        // is meant to ride the remembered row onto disk.
        forks: this.forkSessions.get(p.pane_id) ?? [],
        // Never set here: `agents()` is the author, so none of these can ride a
        // remembered row onto disk against a pane id Herdr recycles.
        shade: null,
        locked: false,
        alias: null,
        launching: false,
        live: dormant === null && !stalled,
        dormant: dormant !== null,
        stalled,
      };

      draft.push({ row, paths });
      // Nothing below applies to a pane with no agent in it: there is no status
      // to announce, no dialog to answer, and no Herdr name to keep in step.
      if (dormant || stalled) continue;
      if (changed) this.announce(row);
      // Off every resync rather than off the transition, so a dialog already on
      // screen when the cockpit started is answered too — and a second prompt
      // arriving before the first's `working` was ever observed does not sit
      // there because the status never appeared to change. It reads a pane only
      // when the human has turned it on, and answers each screen once.
      if (row.status === 'blocked') void answerChromeDialog(this.herdr, p.pane_id, name);
      // An API error leaves the agent idle, not blocked, so Herdr's status says
      // nothing about it — this is the only thing that will tell you it stopped.
      // Announced on the transition only, and never for what was already on
      // disk when the harness started.
      if (this.started && row.error && row.error !== prev?.error) {
        this.notify({ title: `${row.name} hit an error`, body: row.error, urgent: true });
      }
      this.syncName(p, desired, existing);
    }

    annotateContention(draft);

    const next = new Map(draft.map((d) => [d.row.paneId, d.row]));
    for (const [paneId, old] of this.rows) {
      if (next.has(paneId)) continue;
      // A launch that never came up has no conversation to remember, and it
      // did not exit. One that came up after all is still in `next`.
      if (!old.stalled) this.history.remember(old);
      // Herdr recycles pane ids, so a trace kept past the pane it describes
      // would put a fork on whatever agent inherits the id next — and equally a
      // dead agent's hold on a slot, or its model and level. Not the shade: a
      // Herdr restart looks exactly like every pane going, and `Shades` is
      // bounded by recency instead.
      this.forked.delete(paneId);
      this.forkSessions.delete(paneId);
      this.locks.delete(paneId);
      this.switchedTo.delete(paneId);
      this.startedBy.delete(paneId);
      this.effortSwitchedTo.delete(paneId);
      forgetChromeDialog(paneId);
      this.onSessionGone(paneId);
      if (this.started && !old.stalled) {
        this.notify({
          title: `${old.name} exited`,
          body: `${old.repo} · the pane is gone`,
          urgent: true,
        });
      }
    }

    for (const w of workspaces) {
      w.agentCount = draft.filter((d) => d.row.workspaceId === w.id).length;
    }

    this.rows = next;
    this.workspaces = workspaces;
    this.started = true;
    this.onChange();
  }

  /**
   * The directory this space works in: whatever it is already pinned to, or the
   * one seed it is allowed to take from its panes.
   *
   * Seeding writes through to `dirs`, so a space is read off its panes exactly
   * once and is a fixed fact afterwards. A seed that finds nothing pins
   * nothing — the space simply has no dir until it grows a pane worth reading
   * or the human types one, and starting an agent in it already refuses.
   */
  private spaceDir(id: string, panes: PaneInfo[], names: Map<string, string>): string | null {
    const pinned = this.dirs.get(id);
    if (pinned !== undefined) return pinned;
    const seed = seedCwd(panes, id, names);
    if (seed !== null) this.dirs.set(id, seed);
    return seed;
  }

  private notify(n: Notification): void {
    notify(this.herdr, n, this.prefs.get().sound !== false);
  }

  private announce(row: AgentRow): void {
    if (row.status === 'blocked') {
      this.notify({
        title: `${row.name} is blocked`,
        body: row.activity ?? `${row.repo} · waiting on you`,
        urgent: true,
      });
    } else if (row.status === 'done') {
      this.notify({
        title: `${row.name} finished`,
        body: row.todo ?? row.activity ?? row.repo,
        urgent: false,
      });
    }
  }

  /**
   * Keep the agent's name tracking its terminal title.
   *
   * Naming once and freezing left rows describing work that had long since
   * moved on — an agent that spent an hour building a server still read
   * "grill-me-session-for-product". Claude Code revises its own title only
   * occasionally, so following it is cheap: a rename fires only when the
   * derived slug actually changes.
   *
   * A name we did not set is left alone. That is the whole reason `namedAs`
   * exists — without it, renaming on every title change would silently clobber
   * a name the human chose.
   */
  private syncName(pane: PaneInfo, desired: string | null, existing: string | undefined): void {
    if (!desired || desired === existing) return;
    // Generic titles produce no usable slug, so deriveName already returned null.
    // A name that is not the one we recorded was set by the human: leave it.
    if (existing !== undefined && this.namedAs.get(pane.pane_id) !== existing) return;
    if (this.namedAs.get(pane.pane_id) === desired) return; // rename already in flight

    this.namedAs.set(pane.pane_id, desired);
    void this.herdr.rename(pane.pane_id, desired).catch(() => {
      // A clash or a rejected slug is not worth reporting; the title still shows.
      this.namedAs.delete(pane.pane_id);
    });
  }

}

/**
 * The session a pane still holds with no agent running in it, or null.
 *
 * Herdr restores a saved session by typing `claude --resume <id>` into a fresh
 * shell, and the pane carries the id from before it types. When that resume
 * fails the pane is left a bare shell still holding it — measured 2026-10-10:
 * Claude Code was updating itself and its `claude` shims were gone for ~10s,
 * exactly when Herdr typed into ten panes, and all ten conversations vanished
 * from the board, which had dropped every pane with no `agent`. Nothing else
 * leaves this shape: `/exit` and a killed process both clear `agent_session`,
 * measured on a live pane, so an agent that ended is never mistaken for one.
 *
 * The tab label is what keeps instruments off the board here, since a pane with
 * no agent has no Herdr name for `isInstrument` to read — and a dormant aside on
 * the board would claim its parent's whole changelist (invariant 18).
 */
export function dormantSession(p: PaneInfo, tabLabel: string | null | undefined): string | null {
  const session = p.agent_session;
  if (p.agent || !session || session.kind !== 'id' || session.agent !== 'claude') return null;
  if (
    tabLabel === ASIDE_FORK.label || tabLabel === RUN_FORK.label
    || tabLabel === 'usage' || tabLabel === 'ping' || tabLabel === 'summary'
  ) return null;
  return session.value;
}

/**
 * Whether a pane is a launch that never came up: Herdr registered the agent —
 * and with it the name — but nothing is running, and it has been pending far
 * longer than any real start. Measured: a start whose `claude` the shell could
 * not find stayed `launch_pending` with no kind indefinitely, the pane a bare
 * shell under the error, and the board dropped it like any shell — so the only
 * trace was a start refusing the name it still held.
 */
export function launchStalled(p: PaneInfo, pendingSince: number | undefined, now: number): boolean {
  return !p.agent && pendingSince !== undefined && now - pendingSince >= STALLED_AFTER_MS;
}

/**
 * The one reading a space's panes are allowed to give of where it works, taken
 * once and pinned by `spaceDir`.
 *
 * AGENTS ARE THE EVIDENCE, and shells are only what is left when there are no
 * agents. A pane sitting at a shell is as often a window someone opened
 * elsewhere and forgot as it is the space's work, and on the board this was
 * observed dragging a space into another repo. An agent, by contrast, was
 * started to do the work that space exists for.
 *
 * Instruments never vote at all. The usage agent runs in `~/.harness`, which is
 * nobody's repo, and an aside runs in its parent's cwd — a second voice for a
 * directory that already has one.
 */
export function seedCwd(
  panes: PaneInfo[],
  workspaceId: string,
  names: Map<string, string>,
): string | null {
  const mine = panes.filter(
    (p) => p.workspace_id === workspaceId && p.cwd && !isInstrument(names.get(p.pane_id)),
  );
  const agents = mine.filter((p) => p.agent);
  return leader((agents.length > 0 ? agents : mine).map((p) => p.cwd));
}

/**
 * The cwd more panes share than any other, or null when nothing is ahead.
 *
 * A tie has to answer null. Whichever cwd Herdr happened to list first is not
 * evidence of anything, and a seed is kept for the life of the space — so a
 * coin flip here is not a wrong dir for one heartbeat but a wrong dir until
 * somebody notices. Nothing is the honest reading, and it costs one typed path.
 */
function leader(cwds: string[]): string | null {
  const counts = new Map<string, number>();
  for (const cwd of cwds) counts.set(cwd, (counts.get(cwd) ?? 0) + 1);

  let best: string | null = null;
  let bestCount = 0;
  let tied = false;
  for (const [cwd, n] of counts) {
    if (n > bestCount) {
      best = cwd;
      bestCount = n;
      tied = false;
    } else if (n === bestCount) {
      tied = true;
    }
  }
  return tied ? null : best;
}

/** Blocked first, then longest-waiting first within each status. */
function compare(a: AgentRow, b: AgentRow): number {
  const byStatus = STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
  if (byStatus !== 0) return byStatus;
  return (a.stateSince ?? '').localeCompare(b.stateSince ?? '');
}

/**
 * Puts every locked agent back at its slot, leaving everything else in the
 * attention order it arrived in.
 *
 * A second pass rather than a clause inside `compare`, and it has to be: a
 * comparator that consulted the lock for two rows of one space and the status
 * for two rows of different spaces would be intransitive (locked A<B, status
 * B<C, status C<A), and `sort` given an inconsistent comparator is free to
 * produce anything — including scrambling the very slots that were locked. Here
 * each space's members are permuted within the positions they already occupy, so
 * the result is a permutation of a totally ordered list.
 */
function arrange(rows: AgentRow[], locks: Map<string, number>): AgentRow[] {
  if (locks.size === 0) return rows;
  const out = [...rows];
  const spaces = new Set(rows.filter((r) => locks.has(r.paneId)).map((r) => r.workspaceId));
  for (const workspaceId of spaces) {
    const at: number[] = [];
    for (let i = 0; i < out.length; i++) {
      if (out[i]!.workspaceId === workspaceId) at.push(i);
    }
    const placed = place(at.map((i) => out[i]!), locks);
    at.forEach((i, n) => { out[i] = placed[n]!; });
  }
  return out;
}

/**
 * One space's agents: the locked ones at their slots, everyone else filling the
 * gaps in the order they came in, which is the attention sort.
 *
 * A slot is an absolute position in the space, so it is clamped to the list as
 * it stands now — agents come and go, and a slot recorded when the space held
 * six means nothing once it holds two. An over-large slot therefore lands on the
 * next gap ascending, and so does the loser of a contested one; it terminates
 * because there are never more locks than positions.
 *
 * The NEWEST lock wins a contested slot and displaces the incumbent to that next
 * gap, which is the only resolution that matches the gesture: dropping a row
 * where another is held has to put it there, or the insertion line promised
 * something the board then refuses. Recency is the lock map's insertion order —
 * see `Board.lock`.
 */
function place(members: AgentRow[], locks: Map<string, number>): AgentRow[] {
  const n = members.length;
  const slots: Array<AgentRow | null> = Array.from({ length: n }, () => null);
  const free = members.filter((m) => !locks.has(m.paneId));
  const recency = [...locks.keys()];
  const held = members
    .filter((m) => locks.has(m.paneId))
    .sort((a, b) =>
      locks.get(a.paneId)! - locks.get(b.paneId)!
      || recency.indexOf(b.paneId) - recency.indexOf(a.paneId));

  for (const m of held) {
    let i = Math.min(Math.max(locks.get(m.paneId)!, 0), n - 1);
    while (slots[i] !== null) i = (i + 1) % n;
    slots[i] = m;
  }
  let next = 0;
  return slots.map((m) => m ?? free[next++]!);
}

/**
 * Panes that are instruments of ours rather than the human's agents: they have
 * no work and no changelist, and an aside additionally carries a copy of its
 * parent's `toolUseResult` entries, which on the board would read as the aside
 * having done the parent's work (invariant 10). They are still real panes in
 * Herdr, labelled `usage`, `ping`, `aside` and `aside-run`, so they remain
 * findable there.
 *
 * An aside gets no row of its own, which is the whole of what invariants 10 and
 * 18 ask for. Its STATUS is a dot on its parent's row — see `forkStatuses`. The
 * run fork is named `aside-…-run` so this prefix covers it too, and its status
 * reaches nothing: the ring looks up the aside's name alone.
 *
 * Matched by prefix, which means an agent the human hand-named `aside-…` would
 * vanish from the board. Deliberate: a registry of exact pane ids would not
 * survive a harness restart, and being findable by name after one is the whole
 * reason asides are named after their parent's pane.
 */
function isInstrument(name: string | undefined): boolean {
  return name === USAGE_AGENT || name === PING_AGENT || name === SUMMARY_AGENT || isAside(name);
}

/** The one rule mapping a Herdr name onto "this pane is somebody's fork". */
const isAside = (name: string | undefined): boolean => name?.startsWith(ASIDE_PREFIX) ?? false;

/**
 * Fork name → the pane running it, for the one dot a fork gets on its parent's
 * row and the session it is recorded under. Keyed by name because `asideName`
 * is the only mapping there is between a parent and its fork, and it does not
 * invert.
 *
 * Only the pane's status and session are read, and nothing has to be read
 * elsewhere: its pane is already in the snapshot the heartbeat fetched, so
 * this costs no request. Never its transcript (invariant 18). The `agent`
 * guard is the main loop's own — a fork is present when its agent is, not when
 * a pane that once held one still exists.
 */
function forkPanes(panes: PaneInfo[], names: Map<string, string>): Map<string, PaneInfo> {
  const out = new Map<string, PaneInfo>();
  for (const p of panes) {
    const name = names.get(p.pane_id);
    if (p.agent && name !== undefined && isAside(name)) out.set(name, p);
  }
  return out;
}

/**
 * Whether an agent's writes count in the contention join at all.
 *
 * An investigation is not modifying anything, so it neither reports a collision
 * nor causes one — a warning either way would be about work that is not
 * happening. The exception is an investigation that has written SINCE it began:
 * that collision is real, and the flag beside its chip is already reporting the
 * writes, so hiding them here would be the one thing invariant 10 exists to
 * prevent. Its pre-investigation files are left out with it; another agent
 * overwriting one shows up as a `stale` hunk, which is that fact's own signal.
 */
function contends(row: AgentRow): boolean {
  return row.assignment?.kind !== 'investigate' || row.assignment.filesSince > 0;
}

/**
 * Two agents that wrote the same path are contending; both rows say so. Rows
 * left out of the join keep the empty list they were built with.
 */
function annotateContention(draft: Array<{ row: AgentRow; paths: string[] }>): void {
  const writers = draft.filter(({ row }) => contends(row));
  const byPath = new Map<string, string[]>();
  for (const { row, paths } of writers) {
    for (const p of paths) byPath.set(p, [...(byPath.get(p) ?? []), row.name]);
  }
  for (const { row, paths } of writers) {
    const others = new Set<string>();
    for (const p of paths) {
      for (const other of byPath.get(p) ?? []) if (other !== row.name) others.add(other);
    }
    row.contendedWith = [...others];
  }
}

function deriveName(title: string | null | undefined): string | null {
  if (!title || GENERIC_TITLE.test(title)) return null;
  const full = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '');
  // Herdr caps names at 32 chars. Cut at a word boundary rather than mid-word:
  // "debug-missing-uuid-in-subscripti" reads worse than "debug-missing-uuid-in".
  let slug = full;
  if (slug.length > 32) {
    const cut = slug.slice(0, 32);
    const lastDash = cut.lastIndexOf('-');
    slug = lastDash > 8 ? cut.slice(0, lastDash) : cut;
  }
  slug = slug.replace(/-+$/, '');
  return /^[a-z]/.test(slug) ? slug : null;
}

function uniqueName(base: string | null, used: Set<string>): string | null {
  if (!base) return null;
  if (!used.has(base)) return base;
  for (let n = 2; n < 20; n++) {
    const candidate = `${base.slice(0, 29)}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return null;
}
