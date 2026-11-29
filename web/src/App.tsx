import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AGENT_SHADES, type AccountKey, type AccountView, type AgentRow, type AgentShade,
  type KnownAccount, retryable, sameAccount, type UsageView, type WorkspaceRow,
} from '@harness/shared';
import { ASSIGN, AgentView, PROMPT_ROW_H, StartingView, nameTone, pruneDrafts } from './Agent.js';
import { useCopyOnSelect } from './copyOnSelect.js';
import { Settings } from './Settings.js';
import { ContextMeter, ForkRing, Spinner, StatusDot, Working } from './Status.js';
import { useTheme } from './theme.js';
import { since, useApi, useHarness, wantsAttention } from './useHarness.js';

/**
 * One column of spaces with their agents nested underneath, and one agent's
 * detail. Grouping is the only thing that reorders the board — inside a space
 * the order the server sent is preserved untouched, whether that is the
 * attention sort or one a human dragged the rows into.
 *
 * A space owns the directory its agents run in, so starting one is a single
 * click with nothing to fill in. Everything editable is edited in place: an
 * agent has a name, a space has a name and a directory.
 */
export function App(): React.ReactElement {
  const state = useHarness();
  const { post } = useApi();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** `↻` is out: its ping runs a fresh agent, which takes seconds. */
  const [refreshing, setRefreshing] = useState(false);
  /** The OS folder dialog is up, waiting on the human — see `newSpace`. */
  const [picking, setPicking] = useState(false);
  const { theme, toggle: toggleTheme } = useTheme(state.prefs);
  const copyOnSelect = useCopyOnSelect(state.prefs);
  /**
   * Read straight off the broadcast, with no copy of its own: the server is what
   * plays the sound, so a click it never took changed nothing, and the switch
   * must not say it did.
   */
  const soundOn = state.prefs?.sound !== false;
  /**
   * Held here rather than in the agent view: the panel is docked to this column,
   * and the agent view remounts on every `/clear`, which would drop it.
   */
  const [usage, setUsage] = useState<UsageView | null>(null);
  /** Quitting closes the only window onto the agents, so it asks first. */
  const [confirmQuit, setConfirmQuit] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** The space an agent is being started in, until the start returns. */
  const [starting, setStarting] = useState<string | null>(null);

  // Elapsed times are relative, so the board has to re-render on its own.
  const [, setClock] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setClock((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, []);

  // Spaces come and go with Herdr, so expansion is tracked as the collapsed
  // exception: a space we have never seen shows its agents.
  const toggle = (id: string): void =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const groups = useMemo(() => groupBySpace(state.agents, state.workspaces), [
    state.agents,
    state.workspaces,
  ]);
  const current = useMemo(
    () => [...state.agents, ...state.recent, ...state.archive.rows].find((a) => a.paneId === selected) ?? null,
    [state.agents, state.recent, state.archive, selected],
  );
  /**
   * Starts shut, like nothing else in the column: it is a cache of what is
   * finished, and open it took the room the live agents are here for. In memory
   * like a space's toggle, so a reload shuts it again.
   */
  const [recentOpen, setRecentOpen] = useState(false);

  // RECENT is our own cache, not Herdr's, so forgetting is immediate and has no
  // undo: the link from a closed agent to its transcript lives nowhere else.
  const forgetOne = async (paneId: string): Promise<void> => {
    await post(`/api/recent/${paneId}/remove`).catch(() => {});
    if (selected === paneId) setSelected(null);
  };

  const forgetAll = async (): Promise<void> => {
    await post('/api/recent/clear').catch(() => {});
    // Only drop the selection if it was one of the rows just forgotten.
    if (selected !== null && !state.agents.some((a) => a.paneId === selected)) setSelected(null);
  };

  /** Picking an agent is a request to look at it, so it takes the pane back. */
  const select = (paneId: string): void => {
    setSelected(paneId);
    setSettingsOpen(false);
    setStarting(null);
  };

  // Ending clears only its own placeholder, so one space's start finishing does
  // not uncover another's still in flight.
  const start = (where: string, on: boolean): void => {
    setStarting((cur) => (on ? where : cur === where ? null : cur));
    if (on) setSettingsOpen(false);
  };

  /**
   * A space starts from the folder it is for, and a cancelled dialog creates
   * nothing. A dialog that FAILS (503) still creates one, folderless: otherwise
   * a machine with no dialog to open could not make a space at all, and ✎ is
   * where its path gets typed. A 409 is a dialog already open elsewhere, which
   * is not a failure and must not leave a stray space behind.
   */
  const newSpace = async (): Promise<void> => {
    if (picking) return;
    setError(null);
    setPicking(true);
    try {
      let dir: string | null;
      try {
        ({ dir } = await post<{ dir: string | null }>('/api/pick-dir'));
      } catch (e) {
        if ((e as { status?: number }).status !== 503) throw e;
        await post('/api/workspaces');
        setError(`${(e as Error).message} — created without a folder; ✎ to type one`);
        return;
      }
      if (dir !== null) await post('/api/workspaces', { dir });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPicking(false);
    }
  };

  const offline = !state.connected || !state.herdrConnected;

  // Only off a board that is whole: before `hello`, or with Herdr down, the row
  // list is empty or stale and would prune every draft there is. Never off an
  // EMPTY one either — a restarted server says hello with no rows, and Herdr
  // connected, until its first resync lands.
  useEffect(() => {
    if (!offline && state.agents.length > 0) pruneDrafts(new Set(state.agents.map((a) => a.paneId)));
  }, [offline, state.agents]);

  return (
    <div className="flex h-screen flex-col">
      {/*
        Ahead of the offline banner, and replacing it: the socket really is down,
        but "retrying" would be a promise nothing is going to keep.
      */}
      {state.quit ? (
        <div className="bg-neutral-800 px-3 py-1 text-xs text-neutral-300">
          The harness has quit. Your agents are still running in Herdr — start it again with
          {' '}<code className="text-neutral-200">harness</code>.
        </div>
      ) : offline && (
        <div className="bg-amber-900/40 px-3 py-1 text-xs text-amber-300">
          {!state.connected
            ? '⚠ harness disconnected — retrying'
            : `⚠ Herdr disconnected${state.herdrError ? ` — ${state.herdrError}` : ''} — retrying`}
        </div>
      )}

      {/*
        Only when the board is otherwise fine — an offline banner already says
        everything, and two amber strips at once would read as two faults.
        Sky rather than amber for the same reason: nothing is wrong.
      */}
      {!offline && state.herdrWarning && (
        <div className="bg-sky-900/40 px-3 py-1 text-xs text-sky-300">ℹ {state.herdrWarning}</div>
      )}

      <div className={`flex min-h-0 flex-1 ${offline ? 'opacity-60' : ''}`}>
        {/*
          A column, not a scroll box: the usage limits are pinned to its foot and
          the spaces scroll past them. Nothing about usage belongs in the agent
          view — it is an account-wide fact that happens to be read through one
          agent's terminal.
        */}
        <aside className="flex w-96 shrink-0 flex-col border-r border-neutral-800 text-xs">
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            <div className="mb-1 flex items-center px-1 text-neutral-500">
              <span>SPACES</span>
              {/*
                Herdr feeds pushes only to its newest subscriber, so another
                process subscribing silently and permanently stops ours — the
                board then keeps resyncing on its heartbeat but stops feeling
                live. This takes the stream back, and is the honest answer to
                "is this actually current?". It also pings a fresh agent of the
                harness's own, which is what wakes agents stalled on API timeouts.
              */}
              <IconButton
                label="↻"
                title="Reclaim the event stream, resync, and ping a fresh agent to wake stalled ones"
                on={refreshing}
                className={`ml-auto ${refreshing ? 'animate-pulse' : ''}`}
                onClick={() => {
                  setError(null);
                  void post('/api/refresh').catch((e: Error) => setError(e.message));
                  // Only the ping is held off while one is out: reclaiming the
                  // stream is instant and must never wait behind it.
                  if (refreshing) return;
                  setRefreshing(true);
                  void post('/api/ping')
                    .catch((e: Error) => setError(e.message))
                    .finally(() => setRefreshing(false));
                }}
              />
              <IconButton
                label="+"
                title="New space — choose its folder"
                on={picking}
                className={picking ? 'animate-pulse' : ''}
                onClick={() => void newSpace()}
              />
              {/*
                Last, and after the space actions rather than among them: these
                are the app-wide controls, and the SPACES header is the only
                chrome there is to hang them on.
              */}
              <IconButton
                label={theme === 'light' ? '◐' : '◑'}
                title={`Switch to ${theme === 'light' ? 'dark' : 'light'}`}
                onClick={toggleTheme}
              />
              <IconButton
                label="⧉"
                title={`Copy text selected in the agent view: ${copyOnSelect.on ? 'on' : 'off'}`}
                on={copyOnSelect.on}
                onClick={copyOnSelect.toggle}
              />
              <IconButton
                label="♪"
                title={`Notification sounds: ${soundOn ? 'on' : 'off'} — the alerts still appear either way`}
                on={soundOn}
                onClick={() => void post('/api/prefs', { sound: !soundOn }).catch((e: Error) => setError(e.message))}
              />
              <IconButton
                label="⚙"
                title={state.update?.available
                  ? `${state.update.latest} is out — settings has the update`
                  : 'Rules, checkouts and the files the agents depend on'}
                marked={state.update?.available}
                onClick={() => setSettingsOpen((s) => !s)}
              />
              <IconButton
                label={<PowerIcon />}
                title="Quit the harness — the agents keep running"
                onClick={() => setConfirmQuit(true)}
              />
            </div>
            {confirmQuit && (
              <div className="mb-1 flex flex-wrap items-center gap-x-2 px-1 text-amber-300">
                <span>Quit the harness? Agents keep running in Herdr; only the cockpit closes.</span>
                <button
                  onClick={() => {
                    setError(null);
                    setConfirmQuit(false);
                    void post('/api/quit').catch((e: Error) => setError(e.message));
                  }}
                  className="text-amber-200 hover:text-amber-100"
                >
                  quit
                </button>
                <button
                  onClick={() => setConfirmQuit(false)}
                  className="text-neutral-500 hover:text-neutral-300"
                >
                  cancel
                </button>
              </div>
            )}
            {error && <div className="mb-1 px-1 text-amber-400">{error}</div>}

            {groups.length === 0 && <div className="px-1 py-2 text-neutral-600">No spaces.</div>}
            {groups.map((g) => (
              <Space
                key={g.id}
                group={g}
                open={!collapsed.has(g.id)}
                onToggle={() => toggle(g.id)}
                selected={selected}
                onSelect={select}
                onStarting={start}
                // Matched on the directory, never the workspace id: Herdr
                // recycles ids, and an archive must come back with its space.
                archived={g.dir === null ? [] : state.archive.rows.filter((r) => r.cwd === g.dir)}
              />
            ))}

            {state.archive.unreadable.length > 0 && (
              <div className="mt-2 px-1 text-amber-400" title={state.archive.unreadable.join('\n')}>
                ⚠ {state.archive.unreadable.length} archived conversation
                {state.archive.unreadable.length === 1 ? '' : 's'} could not be read — left in ~/.harness/archive
              </div>
            )}

            {state.recent.length > 0 && (
              <>
                <div className="mt-4 mb-1 flex items-center px-1 text-neutral-500">
                  <button onClick={() => setRecentOpen(!recentOpen)} className="flex items-center gap-1 hover:text-neutral-300">
                    <span className="text-neutral-700">{recentOpen ? '▾' : '▸'}</span>
                    RECENT
                    <span className="text-neutral-700">{state.recent.length}</span>
                  </button>
                  <button
                    onClick={() => void forgetAll()}
                    title="Forget every closed agent — this cannot be undone"
                    className="ml-auto px-1 text-neutral-700 hover:text-neutral-300"
                  >
                    ×
                  </button>
                </div>
                {recentOpen && state.recent.slice(0, 12).map((r) => (
                  <ClosedRow
                    key={r.paneId}
                    row={r}
                    selected={selected === r.paneId}
                    onSelect={() => select(r.paneId)}
                    onForget={() => void forgetOne(r.paneId)}
                  />
                ))}
              </>
            )}
          </div>

          <UsageDock view={usage} onView={setUsage} />
        </aside>

        <main className="min-w-0 flex-1 overflow-hidden">
          {/*
            A boolean over the selection rather than a union with it: `selected`
            stays put while this is open, so closing puts you back on the agent
            you were reading.
          */}
          {settingsOpen ? (
            <Settings update={state.update} onClose={() => setSettingsOpen(false)} />
          ) : starting !== null ? (
            <StartingView where={starting} />
          ) : current ? (
            // Keyed on the session too: /clear keeps the pane but starts a new
            // transcript, and turn indices restart, so the view must remount.
            <AgentView
              key={`${current.paneId}:${current.sessionUuid ?? ''}`}
              agent={current}
              tick={state.tick}
              copyOnSelect={copyOnSelect.on}
              offline={offline}
              archived={state.archive.rows.includes(current)}
              onMoved={setSelected}
            />
          ) : (
            <div className="p-6 text-xs text-neutral-600">Select an agent.</div>
          )}
        </main>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/**
 * The account's limits, pinned to the foot of the board.
 *
 * Two bars is the entire answer to the only question `/usage` is ever opened
 * for — how close am I to being cut off, and when does that reset. The panel's
 * other forty lines (cost, per-skill shares, advice about long sessions) are
 * read once out of curiosity and never again, and in a column this narrow they
 * would push the bars off the screen, so the server does not send them.
 *
 * The raw panel is the fallback and nothing more: `/usage` is a terminal dialog
 * Claude Code redraws as it likes, and when a version moves the headings, the
 * text still says what the bars cannot.
 */
function UsageDock(
  { view, onView }: { view: UsageView | null; onView: (view: UsageView | null) => void },
): React.ReactElement {
  const { post } = useApi();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const account = useAccount();

  /**
   * No pane in the request. The server keeps an agent of its own for this, so
   * this reads the same whether every agent is busy, blocked, or there are none
   * at all — and no agent's transcript gains a `/usage` it never asked for.
   * The first reading has to start that agent and takes ~5s; the rest are ~1s.
   */
  const read = async (): Promise<void> => {
    setBusy(true);
    setFailed(null);
    try {
      onView(await post<UsageView>('/api/usage'));
      // The server hangs this reading on the live account, so the rows below
      // are one GET out of date until they are asked again.
      account.reload();
    } catch (e) {
      // Stale bars stay up — they are still the last thing that was true, and
      // they say when.
      setFailed((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const shut = view === null;

  return (
    // `p-2` and one prompt row are that bar's own metrics. Shut, this dock is
    // therefore exactly as tall as it, and since both are pinned to the foot of
    // their column their top borders meet as one rule across the window instead
    // of two at different heights — which is the rule the prompt box's locked
    // mode is locked to.
    <div className="shrink-0 border-t border-neutral-800 p-2 text-xs">
      <div
        style={{ height: PROMPT_ROW_H }}
        className={`flex items-center gap-2 ${shut ? '' : 'mb-1'}`}
      >
        <button
          onClick={() => (shut ? void read() : onView(null))}
          disabled={busy}
          title={shut ? 'Read /usage in the harness’s own agent' : 'Hide the limits'}
          className="flex items-center gap-1.5 text-neutral-500 hover:text-neutral-200 disabled:opacity-40"
        >
          <span className="text-neutral-600">{shut ? '▸' : '▾'}</span>
          USAGE
        </button>
        {busy && <span className="animate-pulse text-neutral-600">reading…</span>}
        {/*
          In the toggle row rather than above it. This dock's shut height is its
          own metric — `p-2` and one prompt row — so that its top border and the
          prompt box's meet as one rule across the window, and a line added above
          would be the one thing that breaks it. It belongs at the foot either
          way: the account is what the bars beside it are measuring.
        */}
        <AccountLine {...account} />
        {!shut && (
          <button
            onClick={() => void read()}
            disabled={busy}
            title="Read it again"
            className="text-neutral-500 hover:text-neutral-200 disabled:opacity-40"
          >
            ↻
          </button>
        )}
      </div>

      {account.open && <AccountPanel {...account} />}

      {failed && <div className="truncate pb-0.5 text-amber-400" title={failed}>⚠ {failed}</div>}

      {view !== null && (
        view.limits.length > 0 ? (
          view.limits.map((limit) => {
            const on = lit(limit.percent);
            return (
            <div key={limit.label} className="py-0.5">
              {/* The lit blocks are the only coloured thing here, so they are
                  the only thing your eye is pulled to. */}
              <div className="flex items-center gap-2">
                <span className="w-28 shrink-0 truncate text-neutral-500" title={limit.label}>
                  {limit.label}
                </span>
                <span className="flex min-w-0 flex-1 gap-px">
                  {Array.from({ length: BLOCKS }, (_, i) => (
                    <span
                      key={i}
                      className={`h-2 flex-1 ${i < on ? barTone(limit.percent) : 'bg-neutral-800'}`}
                    />
                  ))}
                </span>
                <span className="w-8 shrink-0 text-right tabular-nums text-neutral-500">
                  {limit.percent}%
                </span>
              </div>
              {/*
                Every limit's own reset, aligned under its bar. Showing only the
                session's assumed the week can never bite first — but a week at
                90% and a session at 10% is exactly when you need the other date.
              */}
              {limit.resets && (
                <div className="truncate pl-30 text-neutral-600" title={limit.resets}>
                  resets {limit.resets}
                </div>
              )}
            </div>
            );
          })
        ) : (
          <pre className="max-h-40 overflow-auto text-[11px] text-neutral-500">{view.text}</pre>
        )
      )}
    </div>
  );
}


// ---------------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------------

interface AccountControls {
  view: AccountView | null;
  open: boolean;
  busy: boolean;
  error: string | null;
  toggle: () => void;
  reload: () => void;
  switchTo: (email: string | null) => void;
  setLabel: (key: AccountKey, label: string) => void;
  logout: () => void;
  abandon: () => void;
}

/**
 * Which account the agents are spending, and the way to another one.
 *
 * Settings' discipline rather than the board's: one GET, and every write answers
 * with the whole view, so this holds no opinion of its own about who is signed
 * in. It is off the heartbeat entirely — the server has to run `claude` to
 * answer, and the board rebuilds every three seconds.
 *
 * The poll is the whole of waiting for a login. The server keeps no timer: a
 * pending login is finished by somebody reading the view, and this is the
 * somebody. It stops once the login stalls, which leaves `↻` and `×` — pressing
 * `↻` after finishing a slow login in the pane is what completes it.
 */
function useAccount(): AccountControls {
  const { get, post } = useApi();
  const [view, setView] = useState<AccountView | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      setView(await get<AccountView>('/api/account'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [get]);

  useEffect(() => void reload(), [reload]);

  const waiting = view?.pending != null && !view.pending.stalled;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void reload(), 2_000);
    return () => clearInterval(timer);
  }, [waiting, reload]);

  const act = async (path: string, body?: unknown): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setView(await post<AccountView>(path, body));
    } catch (e) {
      setError((e as Error).message);
      // A switch that failed may have left the human logged out, so what the
      // panel shows next has to come from the server rather than from what it
      // was showing before the click.
      void reload();
    } finally {
      setBusy(false);
    }
  };

  return {
    view, open, busy, error,
    toggle: () => setOpen((o) => !o),
    reload: () => void reload(),
    switchTo: (email) => void act('/api/account/switch', { email }),
    setLabel: ({ email, orgId }, label) => void act('/api/account/label', { email, orgId, label }),
    logout: () => void act('/api/account/logout'),
    abandon: () => void act('/api/account/abandon'),
  };
}

/**
 * The account, in one line at the foot of the board. Four states and they read
 * differently on purpose: signed in, signing in, signed out, and no answer at
 * all — the last being a `claude` that is not on PATH, which is a fact about
 * this machine and not about the account.
 */
function AccountLine(
  { view, open, busy, error, reload, toggle }: AccountControls,
): React.ReactElement {
  // A failed GET cannot be allowed to remove this line: the panel that would
  // show the error opens from here, so bailing out takes the error, the retry
  // and the whole account surface with it for the life of the page. One dropped
  // fetch — a `tsx watch` respawn is enough — used to do exactly that.
  if (view === null) {
    return (
      <button
        onClick={reload}
        className={`ml-auto truncate ${error ? 'text-amber-400' : 'text-neutral-600'}`}
        title={error ?? 'Reading the account'}
      >
        {error ? '⚠ account — retry' : '…'}
      </button>
    );
  }

  const { current, pending, available } = view;
  const [label, tone] = pending
    ? pending.stalled
      ? ['login unfinished', 'text-amber-400']
      : ['signing in…', 'animate-pulse text-neutral-400']
    : !available
      ? ['claude not on PATH', 'text-amber-400']
      : current
        ? [current.label ?? current.email, 'text-neutral-500']
        : ['signed out', 'text-amber-400'];

  return (
    <button
      onClick={toggle}
      disabled={busy}
      /* The address belongs here once a name can stand in front of it — it is
         what you check before spending somebody's subscription. */
      title={current
        ? `${current.email} · ${current.subscriptionType ?? 'no plan'} ${current.orgName ?? ''}`.trim()
        : 'Accounts'}
      className={`ml-auto flex min-w-0 items-center gap-1 disabled:opacity-40 hover:text-neutral-200 ${tone}`}
    >
      <span className="truncate">{label}</span>
      <span className="shrink-0 text-neutral-600">{open ? '▾' : '▸'}</span>
    </button>
  );
}

/**
 * Every account the cockpit has seen, and one click to each. They are CAPTURED
 * rather than typed: an account is on this list because it has been signed in
 * on this machine, which is why a new one joins through `another account…` and
 * there is no field to type an address into.
 */
function AccountPanel(
  { view, busy, error, switchTo, setLabel, logout, abandon, reload }: AccountControls,
): React.ReactElement | null {
  if (view === null) return null;
  const { current, known, pending } = view;

  return (
    <div className="mb-1 border-b border-neutral-800 pb-1">
      {error && <div className="truncate pb-0.5 text-amber-400" title={error}>⚠ {error}</div>}

      {pending ? (
        /*
          The one state where the cockpit cannot finish the job. The browser is
          where the login is completed, and until it is, this machine is signed
          out of everything — so the panel says that rather than showing an empty
          account line and letting it be discovered by an agent failing.
        */
        <div className="py-0.5">
          <div className={pending.stalled ? 'text-amber-400' : 'text-neutral-400'}>
            {pending.stalled
              ? 'the login has not finished — complete it in the login pane, then ↻'
              : `finish signing in${pending.email ? ` as ${pending.email}` : ''} — a browser has opened, and the login pane is in Herdr`}
          </div>
          <div className="mt-0.5 flex items-center gap-3">
            <button onClick={reload} disabled={busy} className="text-neutral-400 hover:text-neutral-200 disabled:opacity-40">
              ↻ check
            </button>
            <button onClick={abandon} disabled={busy} className="text-neutral-500 hover:text-amber-400 disabled:opacity-40">
              × give up and close the pane
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Keyed on the ACCOUNT: one address holds two of them, so the email
              is not unique and cannot be the key. */}
          {known.map((a) => (
            <AccountRow
              key={`${a.email}:${a.orgId ?? ''}`}
              account={a}
              live={current !== null && sameAccount(a, current)}
              busy={busy}
              onSwitch={() => switchTo(a.email)}
              onLabel={(label) => setLabel(a, label)}
            />
          ))}
          <div className="mt-0.5 flex items-center gap-3">
            <button onClick={() => switchTo(null)} disabled={busy} className="text-neutral-400 hover:text-neutral-200 disabled:opacity-40">
              + another account
            </button>
            {current && (
              <button onClick={logout} disabled={busy} className="ml-auto text-neutral-600 hover:text-amber-400 disabled:opacity-40">
                log out
              </button>
            )}
          </div>
        </>
      )}

      {/*
        Stated wherever the switch is, not only while one is running: nothing
        here stops, restarts or prompts an agent, and what a switch does to one
        already mid-request is not something the cockpit can see.
      */}
      <div className="pt-1 text-neutral-600">
        Running agents are not touched, and may fail their next request.
      </div>
    </div>
  );
}

/**
 * One account, under whatever the human calls it.
 *
 * The NAME is the row, and the address is the fallback rather than the subject:
 * two accounts at one address are the ordinary case, and neither the
 * organization nor the plan can be relied on to tell them apart — a real one
 * here reports `orgName: null`, and two accounts can share a plan. A name
 * someone chose is the only label guaranteed to distinguish them, so the row is
 * renamed the way a space or an agent is, with `NameEditor` and a hover `✎`.
 */
function AccountRow(
  { account, live, busy, onSwitch, onLabel }: {
    account: KnownAccount;
    live: boolean;
    busy: boolean;
    onSwitch: () => void;
    onLabel: (label: string) => void;
  },
): React.ReactElement {
  const [renaming, setRenaming] = useState(false);

  if (renaming) {
    return (
      <div className="py-0.5">
        <NameEditor
          name={account.label ?? ''}
          onSave={(label) => { setRenaming(false); onLabel(label); }}
          onCancel={() => setRenaming(false)}
        />
      </div>
    );
  }

  const org = `${account.subscriptionType ?? ''} ${account.orgName ?? ''}`.trim();
  return (
    <div className="group/acct py-0.5">
      <div className="flex items-center gap-2">
        <span
          className={`max-w-[55%] shrink-0 truncate ${live ? 'text-neutral-300' : 'text-neutral-500'}`}
          title={account.email}
        >
          {account.label ?? account.email}
        </span>
        <span className="min-w-0 flex-1 truncate text-neutral-700" title={account.email}>
          {org}
        </span>
        {live ? (
          <span className="shrink-0 text-neutral-600">live</span>
        ) : (
          <button
            onClick={onSwitch}
            disabled={busy}
            title={`Sign out and sign in as ${account.email}`}
            /* No `disabled:opacity-40` beside the `opacity-0`: the disabled rule
               is emitted later and wins, so every hidden button would fade into
               view while one is busy. */
            className="shrink-0 text-neutral-600 opacity-0 group-hover/acct:opacity-100 hover:text-neutral-200"
          >
            ⇄ switch
          </button>
        )}
        <IconButton
          label="✎"
          title="Name this profile. Empty restores the address."
          onClick={() => setRenaming(true)}
          className="shrink-0 opacity-0 group-hover/acct:opacity-100"
        />
      </div>
      {/*
        A line of its own rather than a column in the row above: the address and
        the org already compete for that width, and a third truncating thing
        would cost whichever of them is longest.

        NOT SHOWN FOR THE LIVE ACCOUNT, whose current numbers are the bars a few
        pixels above this. A cached copy beside them is redundant at best, and
        at worst a second figure disagreeing with the live one — and the age
        would read as though the bars were that old too.

        No refresh on it, and there cannot be one: these numbers are read by
        driving `/usage` in an agent, which only answers for the account that is
        signed in. Refreshing another account's would mean switching to it, and
        nothing here switches accounts on its own.
      */}
      {!live && account.usage && (
        <div className="truncate pl-0.5 text-neutral-700" title={`as of ${account.usage.at}`}>
          {account.usage.limits.map((l) => `${l.label} ${Math.round(l.percent)}%`).join(' · ')}
          {' · '}
          {since(account.usage.at)} ago
        </div>
      )}
    </div>
  );
}

/**
 * The same thresholds the context meter uses; a limit is a limit. The bar fill
 * is the dock's only colour, so this is the only tone function it needs — the
 * percent text used to be tinted too, which made the reading redundant with the
 * bar beside it and the whole panel read as an alert.
 */
const barTone = (percent: number): string =>
  percent >= 85 ? 'bg-red-400' : percent >= 60 ? 'bg-amber-400' : 'bg-emerald-400';

/**
 * Twenty blocks, one per five percent, because a limit is a thing you read at a
 * glance and blocks are countable where a continuous fill is not. Any usage at
 * all lights one: rounding 2% down to an empty bar would say "none used" of an
 * account that has started spending.
 */
const BLOCKS = 20;
const lit = (percent: number): number => {
  const p = Math.min(100, Math.max(0, percent));
  return p > 0 ? Math.max(1, Math.round((p / 100) * BLOCKS)) : 0;
};

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

interface SpaceGroup {
  id: string;
  label: string;
  dir: string | null;
  /** Whether agents started here may commit and push. A fact about `dir`. */
  gitDelegated: boolean;
  /** Whether agents started here skip every permission prompt. Also about `dir`. */
  autoAccept: boolean;
  /** False for the catch-all group, which Herdr has no workspace for. */
  editable: boolean;
  agents: AgentRow[];
}

/**
 * Every space Herdr reports, plus a trailing group for agents whose space it
 * did not — an agent must never be unreachable because of a missing workspace.
 */
function groupBySpace(agents: AgentRow[], workspaces: WorkspaceRow[]): SpaceGroup[] {
  const byWorkspace = new Map<string, AgentRow[]>();
  for (const a of agents) {
    const list = byWorkspace.get(a.workspaceId);
    if (list) list.push(a);
    else byWorkspace.set(a.workspaceId, [a]);
  }

  const groups: SpaceGroup[] = workspaces.map((w) => ({
    id: w.id,
    label: w.label ?? String(w.number),
    dir: w.dir,
    gitDelegated: w.gitDelegated,
    autoAccept: w.autoAccept,
    editable: true,
    agents: byWorkspace.get(w.id) ?? [],
  }));

  const known = new Set(workspaces.map((w) => w.id));
  const orphans = agents.filter((a) => !known.has(a.workspaceId));
  if (orphans.length > 0) {
    groups.push({
      id: ' orphans',
      label: 'no space',
      dir: null,
      gitDelegated: false,
      autoAccept: false,
      editable: false,
      agents: orphans,
    });
  }
  return groups;
}

/** "…/repos/web.app" — enough of the path to recognise, short enough to fit. */
function shortPath(p: string): string {
  const parts = p.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : p;
}

// ---------------------------------------------------------------------------
// Space
// ---------------------------------------------------------------------------

function Space(
  { group, open, onToggle, selected, onSelect, onStarting, archived }: {
    group: SpaceGroup;
    open: boolean;
    onToggle: () => void;
    selected: string | null;
    onSelect: (paneId: string) => void;
    /** The space's name, as a start begins (`on`) and as it ends. */
    onStarting: (where: string, on: boolean) => void;
    /** Conversations kept from this space's directory, newest first. */
    archived: AgentRow[];
  },
): React.ReactElement {
  const { post } = useApi();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Only ever set for a space that still has agents — see `close`. */
  const [confirming, setConfirming] = useState(false);
  /**
   * The drag in flight, held by the space rather than the row because the space
   * is what owns the list. It also makes the "within a space only" boundary
   * free: another space has no drag of its own, never accepts the dragover, and
   * so the browser refuses the drop with no id comparison anywhere.
   */
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const attention = group.agents.filter(wantsAttention).length;
  /**
   * Fan-out fails together: one proxy hiccup stops every agent with a request in
   * flight, and each then waits for a human. One press answers them all, and
   * never on its own — `chrome.ts` stays the only key pressed unasked.
   */
  const stuck = group.agents.filter((a) => a.live && a.error !== null && retryable(a.error));
  /** Held until every send answers, so a second press cannot queue a second `continue`. */
  const [continuing, setContinuing] = useState(false);
  const continueAll = (): void => {
    setError(null);
    setContinuing(true);
    void Promise.allSettled(stuck.map((a) => post(`/api/agents/${a.paneId}/prompt`, { text: 'continue' })))
      .then((results) => {
        const failed = results.filter((r) => r.status === 'rejected').length;
        if (failed > 0) setError(`continue failed for ${failed} of ${results.length}`);
      })
      .finally(() => setContinuing(false));
  };
  const ids = group.agents.map((a) => a.paneId);

  /** One click, no form: the space already knows where and what to call it. */
  const add = async (): Promise<void> => {
    if (adding) return;
    setAdding(true);
    setError(null);
    onStarting(group.label, true);
    try {
      const { paneId } = await post<{ paneId: string }>(`/api/workspaces/${group.id}/agents`);
      onSelect(paneId);
    } catch (e) {
      // The likeliest failure is a space with no directory yet, so offer it.
      setError((e as Error).message);
      setEditing(true);
    } finally {
      setAdding(false);
      onStarting(group.label, false);
    }
  };

  const save = async (label: string, dir: string, grant: Grant): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      if (label && label !== group.label) {
        await post(`/api/workspaces/${group.id}/rename`, { label });
      }
      // The grants ride on the dir route, so a tick with no path change still
      // has to go — testing the dir alone would make the checkbox a control
      // that silently does nothing. But each goes ONLY when its box moved: the
      // checkbox was seeded from the old directory's grant, so sending it
      // alongside a new path would decide that path's permissions from a fact
      // about a different checkout. Omitted, the server leaves the grant alone.
      const moved: Partial<Grant> = {
        ...(grant.gitDelegated !== group.gitDelegated ? { gitDelegated: grant.gitDelegated } : {}),
        ...(grant.autoAccept !== group.autoAccept ? { autoAccept: grant.autoAccept } : {}),
      };
      if (dir && (dir !== group.dir || Object.keys(moved).length > 0)) {
        await post(`/api/workspaces/${group.id}/dir`, { dir, ...moved });
      }
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /**
   * Locks the dragged agent at the slot it landed on, and only that agent —
   * everything else stays unlocked and keeps sorting by attention around it.
   *
   * The slot is read back out of the sequence the drop would produce rather than
   * derived from the target's index, so the two directions need no separate
   * arithmetic: dragging DOWN onto a row lands below it, dragging up lands
   * above, and either way the row ends where the insertion line was.
   */
  const drop = async (onto: string): Promise<void> => {
    const from = dragging;
    setDragging(null);
    setOver(null);
    if (from === null || from === onto) return;
    const rest = ids.filter((id) => id !== from);
    const at = rest.indexOf(onto);
    if (at === -1) return;
    rest.splice(ids.indexOf(from) < ids.indexOf(onto) ? at + 1 : at, 0, from);
    setError(null);
    await post(`/api/agents/${from}/lock`, { index: rest.indexOf(from) })
      .catch((e: Error) => setError(e.message));
  };

  /** Locks an agent where it currently sits, or releases it. */
  const toggleLock = async (paneId: string, locked: boolean): Promise<void> => {
    setError(null);
    await post(`/api/agents/${paneId}/lock`, { index: locked ? null : ids.indexOf(paneId) })
      .catch((e: Error) => setError(e.message));
  };

  /**
   * Which edge of a row the insertion line sits on, matching `drop`'s rule.
   *
   * The dragged row still has to be one of ours: if its pane exits mid-drag the
   * grip unmounts with it, no `dragend` ever reaches `onEnd`, and the line would
   * otherwise sit on whichever row was last hovered with nothing left to clear it.
   */
  const marker = (paneId: string): 'top' | 'bottom' | null => {
    if (over !== paneId || dragging === null || dragging === paneId) return null;
    if (!ids.includes(dragging)) return null;
    return ids.indexOf(dragging) < ids.indexOf(paneId) ? 'bottom' : 'top';
  };

  /**
   * Closing an empty space is just tidying up after a stray `+`, so it happens
   * on the click. Closing one with agents in it kills them, so that asks first —
   * the difference is what makes the icon safe to put next to `+`.
   */
  const close = async (): Promise<void> => {
    if (group.agents.length > 0 && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await post(`/api/workspaces/${group.id}/close`);
      setConfirming(false);
    } catch (e) {
      setError((e as Error).message);
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="group/space mb-1">
      {editing ? (
        <SpaceEditor
          label={group.label}
          dir={group.dir ?? ''}
          grant={{ gitDelegated: group.gitDelegated, autoAccept: group.autoAccept }}
          busy={busy}
          onError={setError}
          onCancel={() => { setEditing(false); setError(null); }}
          onSave={(label, dir, grant) => void save(label, dir, grant)}
        />
      ) : (
        <div className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-neutral-900">
          <button onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-1 text-left">
            <span className="w-2 shrink-0 text-neutral-600">{open ? '▾' : '▸'}</span>
            <span className="shrink-0 text-neutral-300">{group.label}</span>
            {group.dir && (
              <span className="truncate text-neutral-600" title={group.dir}>
                {shortPath(group.dir)}
              </span>
            )}
            {/*
              Neutral, and that is the whole choice: every coloured thing on
              this column is a claim about an agent's state, and this is a claim
              about configuration. A permission you can only see by opening the
              editor is one you forget you granted.
            */}
            {group.gitDelegated && (
              <span
                className="shrink-0 text-neutral-400"
                title="git is delegated in this checkout — agents started here may commit and push"
              >
                git
              </span>
            )}
            {group.autoAccept && (
              <span
                className="shrink-0 text-neutral-400"
                title="auto-accept is on in this checkout — agents started here are never asked for permission"
              >
                auto
              </span>
            )}
            {/* Collapsing hides rows, so attention has to survive on the header. */}
            {!open && attention > 0 && <span className="shrink-0 text-amber-400">{attention}!</span>}
            <span className="ml-auto shrink-0 pl-1 text-neutral-600">{group.agents.length}</span>
          </button>
          {/*
            Outside the hover strip, and deliberately: this is the way out of an
            arrangement, and it has to be on screen without hunting for it.
            Derived from the rows rather than reported by the space — "does this
            space hold a locked agent" is not a second fact to keep in step.
          */}
          {group.editable && group.agents.some((a) => a.locked) && (
            <IconButton
              label="⇅"
              title="Release every locked agent here and sort by attention again"
              onClick={() => {
                setError(null);
                void post(`/api/workspaces/${group.id}/unlock`)
                  .catch((e: Error) => setError(e.message));
              }}
            />
          )}
          {stuck.length > 0 && (
            <button
              disabled={continuing}
              onClick={continueAll}
              className="shrink-0 rounded px-1 text-red-400 hover:bg-neutral-800 hover:text-red-300 disabled:opacity-40"
              title={`Send “continue” to the ${stuck.length} agent${stuck.length === 1 ? '' : 's'} here stopped on a failed request — a turn each`}
            >
              continue {stuck.length}
            </button>
          )}
          {/* Outside the hover strip too: a start takes ~4s, and it must not
              stop saying so the moment the pointer leaves the header. */}
          {adding && <Spinner />}
          {group.editable && (
            <div className="flex shrink-0 gap-0.5 opacity-0 group-hover/space:opacity-100">
              <IconButton label="✎" title="Rename this space, or change its directory" onClick={() => setEditing(true)} />
              <IconButton label="+" title="Start an agent here" onClick={() => void add()} />
              <IconButton
                label="✕"
                title={group.agents.length > 0 ? 'Close this space — it has agents in it' : 'Close this space'}
                onClick={() => void close()}
              />
            </div>
          )}
        </div>
      )}

      {confirming && (
        <div className="flex items-center gap-2 px-1 pb-0.5 pl-4 text-amber-300">
          <span>
            Close {group.label}? {group.agents.length} agent
            {group.agents.length === 1 ? '' : 's'} die with it.
          </span>
          <button onClick={() => void close()} className="text-amber-200 hover:text-amber-100">close</button>
          <button onClick={() => setConfirming(false)} className="text-neutral-500 hover:text-neutral-300">cancel</button>
        </div>
      )}

      {error && <div className="px-1 pb-0.5 pl-4 text-amber-400">{error}</div>}

      {open && (
        <div className="ml-2 border-l border-neutral-800">
          {group.agents.length === 0 && <div className="py-1 pl-2 text-neutral-700">empty</div>}
          {group.agents.map((a) => (
            <BoardRow
              key={a.paneId}
              agent={a}
              active={selected === a.paneId}
              onClick={() => onSelect(a.paneId)}
              // Null for the orphan group: there is no space to order.
              drag={!group.editable ? null : {
                marker: marker(a.paneId),
                onStart: () => setDragging(a.paneId),
                // The only thing that covers a drop outside every row, and an
                // Escape-cancelled drag.
                onEnd: () => { setDragging(null); setOver(null); },
                onOver: (e) => {
                  if (dragging === null) return;
                  // Without this the drop event never fires at all.
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  setOver(a.paneId);
                },
                onLeave: () => setOver((id) => (id === a.paneId ? null : id)),
                onDrop: () => void drop(a.paneId),
                onToggleLock: () => void toggleLock(a.paneId, a.locked),
              }}
            />
          ))}
          {archived.length > 0 && <ArchivedGroup rows={archived} selected={selected} onSelect={onSelect} />}
        </div>
      )}
    </div>
  );
}

/** A space's kept conversations, at its foot and shut until asked for. */
function ArchivedGroup(
  { rows, selected, onSelect }: { rows: AgentRow[]; selected: string | null; onSelect: (paneId: string) => void },
): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1 pl-2">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-1 text-neutral-600 hover:text-neutral-300">
        <span className="text-neutral-700">{open ? '▾' : '▸'}</span>
        ARCHIVED
        <span className="text-neutral-700">{rows.length}</span>
      </button>
      {open && rows.map((r) => (
        <ClosedRow key={r.paneId} row={r} selected={selected === r.paneId} onSelect={() => onSelect(r.paneId)} />
      ))}
    </div>
  );
}

/**
 * A closed conversation: RECENT's, or an archived one. A row and not a button,
 * because RECENT's × is its own control and buttons cannot nest.
 */
function ClosedRow(
  { row, selected, onSelect, onForget }: {
    row: AgentRow;
    selected: boolean;
    onSelect: () => void;
    onForget?: () => void;
  },
): React.ReactElement {
  return (
    <div className={`flex items-center rounded ${selected ? 'bg-neutral-800' : 'hover:bg-neutral-900'}`}>
      <button
        onClick={onSelect}
        className={`min-w-0 flex-1 truncate px-1 py-0.5 text-left ${selected ? 'text-neutral-200' : 'text-neutral-500'}`}
      >
        {row.name}
      </button>
      {onForget && (
        <button onClick={onForget} title="Forget this agent" className="shrink-0 px-1 text-neutral-700 hover:text-neutral-300">
          ×
        </button>
      )}
    </div>
  );
}

/** What a checkout grants the agents started in it. */
interface Grant {
  gitDelegated: boolean;
  autoAccept: boolean;
}

/**
 * A space is a name, a directory, and what agents started there are allowed to
 * do without asking. Edited in the row itself.
 */
function SpaceEditor(
  { label, dir, grant, busy, onSave, onError, onCancel }: {
    label: string;
    dir: string;
    grant: Grant;
    busy: boolean;
    onSave: (label: string, dir: string, grant: Grant) => void;
    onError: (message: string | null) => void;
    onCancel: () => void;
  },
): React.ReactElement {
  const { post } = useApi();
  const [nextLabel, setNextLabel] = useState(label);
  const [nextDir, setNextDir] = useState(dir);
  const [nextGrant, setNextGrant] = useState(grant);
  const [browsing, setBrowsing] = useState(false);

  /** Fills the field and nothing more: the pick is saved like a typed path. */
  const browse = async (): Promise<void> => {
    onError(null);
    setBrowsing(true);
    try {
      const { dir: picked } = await post<{ dir: string | null }>('/api/pick-dir');
      if (picked !== null) setNextDir(picked);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBrowsing(false);
    }
  };

  const keys = (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter') onSave(nextLabel.trim(), nextDir.trim(), nextGrant);
    if (e.key === 'Escape') onCancel();
  };

  return (
    <div className="rounded bg-neutral-900 p-1">
      <input
        autoFocus
        value={nextLabel}
        onChange={(e) => setNextLabel(e.target.value)}
        onKeyDown={keys}
        placeholder="name"
        className="mb-1 w-full rounded border border-neutral-700 bg-neutral-950 px-1 py-0.5 text-neutral-200"
      />
      <div className="flex gap-1">
        <input
          value={nextDir}
          onChange={(e) => setNextDir(e.target.value)}
          onKeyDown={keys}
          placeholder="~/repos/…  — where agents here run"
          className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-950 px-1 py-0.5 text-neutral-200"
        />
        <button
          disabled={browsing}
          title="Choose the folder in your system's dialog"
          className="shrink-0 text-neutral-500 hover:text-neutral-300 disabled:opacity-40"
          onClick={() => void browse()}
        >
          {browsing ? <Spinner /> : 'browse…'}
        </button>
      </div>
      {/*
        Both caveats are on screen rather than in a tooltip, because both are
        invisible once the box is ticked: the grant is on the PATH, so it
        follows the checkout into every other space pointed at it, and the
        system prompt is fixed when an agent starts, so agents already running
        keep whatever they were told.
      */}
      <label className="mt-1 flex cursor-pointer items-start gap-1.5 px-1 py-0.5 text-neutral-400 hover:text-neutral-200">
        <input
          type="checkbox"
          checked={nextGrant.gitDelegated}
          onChange={(e) => setNextGrant((g) => ({ ...g, gitDelegated: e.target.checked }))}
          className="mt-0.5 shrink-0"
        />
        <span>
          allow agents to commit and push here
          <span className="block text-neutral-600">
            applies to this checkout, so every space on the same path shares it — and only to
            agents started from now on
          </span>
        </span>
      </label>
      {/* The warning is the setting's whole cost, so it is on screen beside the box. */}
      <label className="flex cursor-pointer items-start gap-1.5 px-1 py-0.5 text-neutral-400 hover:text-neutral-200">
        <input
          type="checkbox"
          checked={nextGrant.autoAccept}
          onChange={(e) => setNextGrant((g) => ({ ...g, autoAccept: e.target.checked }))}
          className="mt-0.5 shrink-0"
        />
        <span>
          accept everything automatically
          <span className="block text-neutral-600">
            agents started here run with bypassPermissions and are never asked before an edit, a
            command or a fetch. Ticking it also accepts Claude Code's bypass-mode warning for you
          </span>
        </span>
      </label>
      <div className="mt-1 flex justify-end gap-2">
        <button className="text-neutral-500 hover:text-neutral-300" onClick={onCancel}>cancel</button>
        <button
          disabled={busy}
          className="text-neutral-300 hover:text-neutral-100 disabled:opacity-40"
          onClick={() => onSave(nextLabel.trim(), nextDir.trim(), nextGrant)}
        >
          save
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Agent row
// ---------------------------------------------------------------------------

/**
 * What a row needs to take part in its space's reordering. One object rather
 * than five loose props, and null where a group is not a space at all — that
 * absence is the whole of the "within a space only" rule on this side.
 */
interface RowDrag {
  /** The edge the insertion line sits on while this row is the drop target. */
  marker: 'top' | 'bottom' | null;
  onStart: () => void;
  onEnd: () => void;
  onOver: (e: React.DragEvent) => void;
  onLeave: () => void;
  onDrop: () => void;
  /** Lock this agent where it sits, or release it. The grip's click. */
  onToggleLock: () => void;
}

/**
 * A row's tint, cycled by right-clicking it, for telling apart rows that Herdr
 * gives you nothing to tell apart by.
 *
 * The distinction is carried by HUE and not by brightness: washes of one grey
 * differ by a few percent of luminance against a near-black page and simply do
 * not read across a column you are scanning.
 *
 * The hue STEPS are not uniform, and that is the point — `teal-500` and
 * `lime-500` are light colours, so one alpha across all five would produce
 * washes differing in brightness as much as in hue, and brightness is the
 * channel selection uses. Dropped to `-700`, all five land within 1.93–2.06
 * contrast for the row's recessive `text-neutral-600`, against 1.94 for the
 * selected row today.
 *
 * A shaded row does NOT brighten further when selected: `inset-ring` marks that
 * instead, which is what stops the wash having to climb — at /45 the greens pass
 * straight through the muted text's own luminance and it vanishes (measured 1.04
 * for lime). The cost of the hue is a modest loss on that recessive text, and
 * the primary name stays above 8:1 throughout.
 *
 * `none` keeps the classes the row has always had, so a row nobody has shaded is
 * unchanged.
 *
 * Every class is written out because Tailwind scans source text for candidates:
 * a template-built `bg-${hue}-500/25` compiles to no CSS at all, silently.
 */
const SHADE: Record<'none' | AgentShade, { rest: string; hover: string; active: string }> = {
  none: { rest: '', hover: 'hover:bg-neutral-900', active: 'bg-neutral-800' },
  indigo: { rest: 'bg-indigo-500/25', hover: 'hover:bg-indigo-500/35', active: 'bg-indigo-500/35' },
  teal: { rest: 'bg-teal-700/25', hover: 'hover:bg-teal-700/35', active: 'bg-teal-700/35' },
  lime: { rest: 'bg-lime-700/25', hover: 'hover:bg-lime-700/35', active: 'bg-lime-700/35' },
  rose: { rest: 'bg-rose-500/25', hover: 'hover:bg-rose-500/35', active: 'bg-rose-500/35' },
  purple: { rest: 'bg-purple-500/25', hover: 'hover:bg-purple-500/35', active: 'bg-purple-500/35' },
};

/**
 * The next tint in the queue, and off the end back to none.
 *
 * The `?? null` is load-bearing despite the types calling it redundant:
 * `noUncheckedIndexedAccess` is off, so a read past the end of the array is
 * typed `AgentShade` while actually being `undefined`. Without it the queue
 * hands `undefined` to the route at the wrap and never clears a shade.
 */
const nextShade = (shade: AgentShade | null): AgentShade | null =>
  shade === null ? AGENT_SHADES[0] : (AGENT_SHADES[AGENT_SHADES.indexOf(shade) + 1] ?? null);

function BoardRow(
  { agent, active, onClick, drag }: {
    agent: AgentRow;
    active: boolean;
    onClick: () => void;
    drag: RowDrag | null;
  },
): React.ReactElement {
  const { post } = useApi();
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [closing, setClosing] = useState(false);
  /** The drag image: the row itself, not the illegible 12px glyph you grabbed. */
  const rowRef = useRef<HTMLDivElement | null>(null);
  const shade = SHADE[agent.shade ?? 'none'];

  const cycleShade = async (): Promise<void> => {
    setError(null);
    await post(`/api/agents/${agent.paneId}/shade`, { shade: nextShade(agent.shade) })
      .catch((e: Error) => setError(e.message));
  };

  const rename = async (name: string): Promise<void> => {
    setError(null);
    try {
      await post(`/api/agents/${agent.paneId}/rename`, { name });
      setRenaming(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /**
   * Closes the pane, which ends the agent AND removes it. `/exit` ends the
   * session but leaves the pane behind as a bare shell that the cockpit no
   * longer shows — this is the one action that leaves nothing behind, so it
   * always asks first.
   */
  const close = async (): Promise<void> => {
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setClosing(true);
    setError(null);
    try {
      await post(`/api/agents/${agent.paneId}/close`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setClosing(false);
      setConfirming(false);
    }
  };

  if (renaming) {
    return (
      <div className="border-b border-neutral-900 p-1 pl-2">
        <NameEditor
          name={agent.name}
          onSave={(name) => void rename(name)}
          onCancel={() => { setRenaming(false); setError(null); }}
        />
        {error && <div className="pt-0.5 text-amber-400">{error}</div>}
      </div>
    );
  }

  return (
    <div
      ref={rowRef}
      // The selected row is ringed as well as lit, because once rows carry
      // shades of their own "brighter" no longer means "selected" — an s3 row
      // at rest sits within a step of an unshaded selected one.
      className={`group/row relative flex items-start border-b border-neutral-900 ${
        active ? `${shade.active} inset-ring-1 inset-ring-neutral-600` : `${shade.rest} ${shade.hover}`
      }`}
      // Right-click steps to the next tint. No menu: the queue is short and one
      // gesture on the row itself beats aiming at a swatch, which is also why
      // the native context menu is suppressed rather than replaced.
      onContextMenu={(e) => {
        e.preventDefault();
        if (agent.live) void cycleShade();
      }}
      onDragOver={drag?.onOver}
      onDragLeave={drag?.onLeave}
      onDrop={drag ? (e) => { e.preventDefault(); drag.onDrop(); } : undefined}
    >
      {drag?.marker && (
        // In the gutter between rows rather than as a border, which would jog
        // the row by a pixel as the line appears.
        <div
          className={`pointer-events-none absolute inset-x-0 h-px bg-neutral-400 ${
            drag.marker === 'top' ? '-top-px' : '-bottom-px'
          }`}
        />
      )}
      <button onClick={onClick} className="min-w-0 flex-1 py-1 pl-2 text-left text-xs">
        <div className="flex items-center gap-2">
          <ForkRing fork={agent.aside}>
            <StatusDot agent={agent} />
          </ForkRing>
          {/* On the name, never on the dot: the dot means status and nothing else. */}
          <span className={`truncate ${nameTone(agent.assignment)}`}>{agent.name}</span>
          <ContextMeter context={agent.context} />
          <span className="ml-auto shrink-0 text-neutral-600">{agent.repo}</span>
          <span className="w-8 shrink-0 text-right text-neutral-600">{since(agent.stateSince)}</span>
        </div>
        {/* An error outranks everything else the row could say about now. */}
        {agent.error && (
          <div className="truncate pl-6 text-red-400" title={agent.error}>⚠ {agent.error}</div>
        )}
        {agent.launching && (
          <div className="truncate pl-6"><Spinner label="starting…" /></div>
        )}
        {agent.dormant && (
          <div className="truncate pl-6 text-neutral-500">not running — open to resume</div>
        )}
        {agent.stalled && (
          <div className="truncate pl-6 text-neutral-500">not up after 30s — open to close</div>
        )}
        {agent.goal && (
        <div className={`truncate pl-6 ${agent.goal.met ? 'text-emerald-500' : 'text-violet-400'}`}>
          ◎ {agent.goal.condition}
        </div>
      )}
        {/* Above the todo because it frames it: what the session was set going
            on, then where that has got to. */}
        {agent.assignment && (
          <div
            className={`truncate pl-6 ${ASSIGN[agent.assignment.kind].tone}`}
            title={agent.assignment.text}
          >
            {ASSIGN[agent.assignment.kind].glyph} {agent.assignment.text}
          </div>
        )}
        {/* An investigation that has written files contradicts its own chip, so
            it says so directly under it. Nothing stopped it — this is the whole
            of what the harness can do about it. */}
        {agent.assignment?.kind === 'investigate' && agent.assignment.filesSince > 0 && (
          <div className="truncate pl-6 text-amber-500">
            ⚠ wrote {agent.assignment.filesSince} file
            {agent.assignment.filesSince === 1 ? '' : 's'} while investigating
          </div>
        )}
      {agent.todo && <div className="truncate pl-6 text-neutral-400">▸ {agent.todo}</div>}
        {/* Live work reads as live; the same line goes quiet once it stops. */}
        {agent.status === 'working' && !agent.error ? (
          <div className="flex pl-6"><Working agent={agent} /></div>
        ) : (
          agent.activity && <div className="truncate pl-6 text-neutral-600">{agent.activity}</div>
        )}
        {agent.contendedWith.length > 0 && (
          <div className="truncate pl-6 text-amber-500">
            ⚠ contending with {agent.contendedWith.join(', ')}
          </div>
        )}
      </button>
      {/*
        Reserved width rather than an overlay: nothing shifts, nothing is hidden.
        Right-aligned so ✎ and ✕ land in the same place whether or not this row
        has a grip — an unhovered grip only goes transparent and keeps its box,
        but a group with no drag at all omits it outright.
      */}
      <div className="flex w-14 shrink-0 justify-end pt-1">
        {agent.live && drag && (
          /*
            The drag starts from a grip and not from the row, which is almost
            entirely covered by a <button>: a button swallows the initiating
            mousedown unevenly across engines, and an aborted drag on the row
            would fire its click and select the agent. It sits before ✎ and ✕ so
            a mis-grab hits a button rather than starting a drag.

            A locked agent shows its grip whether or not you are hovering, and
            that is why the grip is outside the strip below — opacity on the
            parent cannot be undone by a child. Being on screen IS the lock
            indicator: an agent held out of the attention sort with nothing
            saying so is an order you cannot account for.
          */
          <span
            draggable
            title={agent.locked
              ? 'Locked to this position — click to release it'
              : 'Drag to lock this agent to a position, or click to lock it here'}
            onClick={drag.onToggleLock}
            onDragStart={(e) => {
              // Firefox will not begin a drag without data on the transfer.
              e.dataTransfer.setData('text/plain', agent.paneId);
              e.dataTransfer.effectAllowed = 'move';
              if (rowRef.current) e.dataTransfer.setDragImage(rowRef.current, 8, 8);
              drag.onStart();
            }}
            onDragEnd={drag.onEnd}
            className={`cursor-grab px-1 select-none hover:text-neutral-200 ${
              agent.locked
                ? 'text-neutral-300'
                : 'text-neutral-500 opacity-0 group-hover/row:opacity-100'
            }`}
          >
            ⠿
          </span>
        )}
        {/* A stalled launch takes ✕ and not ✎: Herdr refuses to rename an
            agent whose startup is pending, and closing is all it is for. */}
        {(agent.live || agent.stalled) && (
          <span className="flex opacity-0 group-hover/row:opacity-100">
            {agent.live && <IconButton label="✎" title="Rename this agent" onClick={() => setRenaming(true)} />}
            <IconButton
              label={closing ? '·' : '✕'}
              title="Close this agent's pane — ends it, and leaves any other pane in its tab running"
              onClick={() => void close()}
            />
          </span>
        )}
      </div>
      {confirming && (
        <div className="absolute right-0 flex items-center gap-2 bg-neutral-950 px-2 py-1 text-amber-300 shadow">
          <span>End {agent.name} and close its tab?</span>
          <button onClick={() => void close()} className="text-amber-200 hover:text-amber-100">close</button>
          <button onClick={() => setConfirming(false)} className="text-neutral-500 hover:text-neutral-300">cancel</button>
        </div>
      )}
    </div>
  );
}

function NameEditor(
  { name, onSave, onCancel }: { name: string; onSave: (name: string) => void; onCancel: () => void },
): React.ReactElement {
  const [next, setNext] = useState(name);
  return (
    <input
      autoFocus
      value={next}
      onChange={(e) => setNext(e.target.value)}
      onBlur={onCancel}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onSave(next.trim());
        if (e.key === 'Escape') onCancel();
      }}
      className="w-full rounded border border-neutral-700 bg-neutral-950 px-1 py-0.5 text-neutral-200"
    />
  );
}

/**
 * ⏻, drawn rather than typed: U+23FB is in none of the page's monospace fonts
 * and Windows' fallback has no glyph for it either, so it rendered as `?` there.
 * The other header glyphs are in every platform's fonts and stay text.
 */
function PowerIcon(): React.ReactElement {
  return (
    <svg
      viewBox="0 0 16 16"
      className="inline-block h-[1em] w-[1em] align-[-0.125em]"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M8 2.5v5" />
      <path d="M4.6 4.6a5 5 0 1 0 6.8 0" />
    </svg>
  );
}

function IconButton(
  { label, title, onClick, on = false, marked = false, className = '' }: {
    label: React.ReactNode;
    title: string;
    onClick: () => void;
    /** Lit as though hovered, for a button that is a switch. */
    on?: boolean;
    /** A dot in the corner: something behind this button is waiting for you. */
    marked?: boolean;
    className?: string;
  },
): React.ReactElement {
  return (
    <button
      title={title}
      onClick={onClick}
      className={`relative rounded px-1 ${on ? 'text-neutral-200' : 'text-neutral-500'} hover:bg-neutral-800 hover:text-neutral-200 ${className}`}
    >
      {label}
      {marked && <span className="absolute right-0 top-0 h-1.5 w-1.5 rounded-full bg-emerald-400" />}
    </button>
  );
}
