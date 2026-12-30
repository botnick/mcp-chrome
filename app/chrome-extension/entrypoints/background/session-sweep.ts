/**
 * Sweeper for the tabs of MCP sessions that are gone.
 *
 * The server tells the extension two things (both ignored by an extension that does not know
 * them, and never sent by a server that does not know them):
 *   - `session_closed {sessionId}`: the session ended (DELETE, idle expiry, eviction). The tabs it
 *     opened itself are closed right away.
 *   - `sessions_alive {sessionIds, orphanGraceSecs?}`: the sessions that are alive now, on
 *     connect and every 30 s. Tabs opened by a session that is NOT in the list (the server was
 *     restarted and forgot it) are orphans: they are closed after a grace period, so a client that
 *     reconnects after the restart can name the tab by tabId and keep working in it. After a
 *     browser restart the tabs Chrome restores into an "MCP" group are orphans the same way.
 *
 * Never closed: a tab the session merely addressed by tabId, a tab outside an "MCP" group, any tab
 * of the user, and any tab whose closing would leave Chrome without a normal window.
 * Nothing is swept before the first `sessions_alive` of the connection (an old server never sends
 * it). Timers are chrome.alarms, so they survive the service worker sleeping.
 */
import { forgetReported, pruneReported } from './tools/browser/download-reported';
import { releaseGifOwner, releaseGifOwnerIfDead } from './tools/browser/gif-owner';
import {
  adoptTab,
  closeAgentTabs,
  forgetSession,
  isAgentGroupTab,
  knownSessionIds,
  resetForBrowserStart,
  sessionOpenedTabs,
  tabOwner,
  sessionLastUsed,
} from './tools/agent-workspace';

const STORAGE_KEY = 'mcpSessionSweep';
const ALARM = 'mcp-session-sweep';
/** How long an orphan stays open (the server can change it in `sessions_alive`). */
export const DEFAULT_ORPHAN_GRACE_MS = 30 * 60 * 1000;

interface SweepState {
  /** A `sessions_alive` arrived since this extension connected. */
  seen?: boolean;
  /** The restored-group check ran once for this browser run (storage.session starts empty with the browser). */
  booted?: boolean;
  alive?: string[];
  /** When the last `sessions_alive` list arrived (ms). */
  aliveAt?: number;
  graceMs?: number;
  /** tabId -> when it became an orphan (ms). */
  marks?: Record<string, number>;
}

let cache: SweepState | null = null;
let loading: Promise<SweepState> | null = null;

/** Concurrent first calls share one load, so no handler works on a copy that is then dropped. */
function load(): Promise<SweepState> {
  if (cache) return Promise.resolve(cache);
  loading ??= (async () => {
    let st: SweepState;
    try {
      st = ((await chrome.storage.session.get(STORAGE_KEY))?.[STORAGE_KEY] as SweepState) || {};
    } catch {
      st = {};
    }
    cache ??= st;
    return cache;
  })().finally(() => {
    loading = null;
  });
  return loading;
}

async function save(st: SweepState): Promise<void> {
  cache = st;
  try {
    await chrome.storage.session.set({ [STORAGE_KEY]: st });
  } catch {
    // memory only
  }
  try {
    if (Object.keys(st.marks ?? {}).length) {
      if (!(await chrome.alarms.get(ALARM))) chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    } else {
      await chrome.alarms.clear(ALARM);
    }
  } catch {
    // alarms unavailable
  }
}

/**
 * Close tabs, but keep at least one normal window alive: a window whose tabs would all go is left
 * alone when it is the last one. Returns the ids actually closed.
 */
async function closeKeepingAWindow(tabIds: number[]): Promise<number[]> {
  if (!tabIds.length) return [];
  const closing = new Set(tabIds);
  const windows = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
  const survivors = windows.filter((w) =>
    (w.tabs ?? []).some((t) => t.id !== undefined && !closing.has(t.id)),
  );
  let toClose = tabIds;
  if (survivors.length === 0) {
    // Everything would go: keep the window of the first tab (and its tabs) and close the rest.
    const keep = windows.find((w) => (w.tabs ?? []).some((t) => closing.has(t.id as number)));
    const keepIds = new Set((keep?.tabs ?? []).map((t) => t.id));
    toClose = tabIds.filter((id) => !keepIds.has(id));
    console.warn('[SessionSweep] last normal window: its tabs stay open');
  }
  if (!toClose.length) return [];
  await closeAgentTabs(toClose).catch(() => undefined);
  return toClose;
}

/** The session ended: close what it opened, forget it. */
export async function onSessionClosed(sessionId: unknown): Promise<void> {
  if (typeof sessionId !== 'string' || !sessionId) return;
  try {
    const tabs = await sessionOpenedTabs(sessionId);
    const closed = await closeKeepingAWindow(tabs.map((t) => t.id as number));
    console.log(`[SessionSweep] session ${sessionId} closed: ${closed.length} tab(s) closed`);
    if (closed.length === tabs.length) await forgetSession(sessionId);
    const st = await load();
    for (const id of closed) delete st.marks?.[String(id)];
    st.alive = (st.alive ?? []).filter((s) => s !== sessionId);
    await forgetReported(sessionId);
    releaseGifOwner(sessionId);
    await save(st);
  } catch (e) {
    console.warn('[SessionSweep] session_closed failed', e);
  }
}

/** The live session list: mark the tabs of every other session (and of restored MCP groups) as orphans. */
export async function onSessionsAlive(sessionIds: unknown, graceSecs?: unknown): Promise<void> {
  if (!Array.isArray(sessionIds)) return;
  try {
    const st = await load();
    const alive = new Set(sessionIds.filter((s): s is string => typeof s === 'string'));
    st.seen = true;
    st.alive = [...alive];
    st.aliveAt = Date.now();
    await pruneReported(alive);
    releaseGifOwnerIfDead(alive, st.aliveAt);
    if (typeof graceSecs === 'number' && graceSecs > 0) st.graceMs = graceSecs * 1000;
    const marks = (st.marks ??= {});
    const now = Date.now();
    for (const sid of await knownSessionIds()) {
      for (const t of await sessionOpenedTabs(sid)) {
        const key = String(t.id);
        if (alive.has(sid)) delete marks[key];
        else marks[key] ??= now;
      }
    }
    // First list of this browser run: tabs Chrome restored into an "MCP" group have no owner.
    if (!st.booted) {
      st.booted = true;
      for (const t of await chrome.tabs.query({})) {
        if (typeof t.id !== 'number' || (await tabOwner(t.id))) continue;
        if (await isAgentGroupTab(t)) marks[String(t.id)] ??= now;
      }
    }
    // Marks of tabs that are gone or left the group are dropped.
    for (const key of Object.keys(marks)) {
      try {
        const t = await chrome.tabs.get(Number(key));
        if (!(await isAgentGroupTab(t))) delete marks[key];
      } catch {
        delete marks[key];
      }
    }
    await save(st);
  } catch (e) {
    console.warn('[SessionSweep] sessions_alive failed', e);
  }
}

/** Browser start: the tabs Chrome restored into an "MCP" group belong to no live session. */
export async function markRestoredGroupTabs(): Promise<void> {
  try {
    const st = await load();
    const marks = (st.marks ??= {});
    const now = Date.now();
    for (const t of await chrome.tabs.query({})) {
      if (typeof t.id === 'number' && (await isAgentGroupTab(t))) marks[String(t.id)] ??= now;
    }
    await save(st);
  } catch (e) {
    console.warn('[SessionSweep] could not mark restored tabs', e);
  }
}

/**
 * A session names a tab by tabId. If that tab is an orphan (or belongs to a session that is no
 * longer alive) the session takes it over: it is not closed any more, and later calls use it.
 */
export async function claimIfOrphan(sessionId: string, tabId: number): Promise<void> {
  try {
    const st = await load();
    const key = String(tabId);
    const marked = st.marks?.[key] !== undefined;
    const owner = await tabOwner(tabId);
    // "Not in the live list" only means dead for a session that was already around when the list was
    // made: one that started after it (the list comes every 30 s) is alive, whatever the list says.
    const ownerDead =
      !!owner &&
      owner !== sessionId &&
      st.seen === true &&
      !(st.alive ?? []).includes(owner) &&
      ((await sessionLastUsed(owner)) ?? 0) < (st.aliveAt ?? 0);
    if (!marked && !ownerDead) return;
    await adoptTab(sessionId, tabId);
    if (st.marks) delete st.marks[key];
    await save(st);
    console.log(`[SessionSweep] session ${sessionId} took over orphan tab ${tabId}`);
  } catch (e) {
    console.warn('[SessionSweep] claim failed', e);
  }
}

/** Alarm tick: close the orphans whose grace period is over. */
export async function sweepOrphans(): Promise<number> {
  const st = await load();
  if (!st.seen) return 0; // no sessions_alive yet: the server may be an old one, never sweep blindly
  const grace = st.graceMs ?? DEFAULT_ORPHAN_GRACE_MS;
  const now = Date.now();
  const marks = (st.marks ??= {});
  const due: number[] = [];
  for (const [key, since] of Object.entries(marks)) {
    if (now - since < grace) continue;
    const id = Number(key);
    try {
      const t = await chrome.tabs.get(id);
      const owner = await tabOwner(id);
      if ((await isAgentGroupTab(t)) && !(owner && (st.alive ?? []).includes(owner))) due.push(id);
      else delete marks[key];
    } catch {
      delete marks[key];
    }
  }
  const closed = await closeKeepingAWindow(due);
  for (const id of closed) delete marks[String(id)];
  // Sessions whose tabs are all gone no longer need a record.
  for (const sid of await knownSessionIds()) {
    if (!(st.alive ?? []).includes(sid) && (await sessionOpenedTabs(sid)).length === 0) {
      await forgetSession(sid);
    }
  }
  await save(st);
  if (closed.length) console.log(`[SessionSweep] closed ${closed.length} orphan tab(s)`);
  return closed.length;
}

/** Register the alarm listener (must run at service-worker start). */
export function initSessionSweep(): void {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM) void sweepOrphans();
  });
  chrome.runtime.onStartup.addListener(() => {
    // Ids from the last browser run name other tabs/windows now: forget them before anything uses them.
    void resetForBrowserStart().then(markRestoredGroupTabs);
  });
}
