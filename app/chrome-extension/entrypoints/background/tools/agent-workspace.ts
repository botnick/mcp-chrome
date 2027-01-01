/**
 * Agent workspace: the agent works in its own background tabs, inside a tab group titled
 * "MCP", so it never fights the human for the active tab or window focus.
 *
 * Default target for a tool call without tabId (see resolveDefaultTab):
 *   1. the active tab inside an "MCP" group (the human can hand a tab over by dragging it
 *      into the group and selecting it),
 *   2. the agent's current tab (last tab it opened / navigated / addressed), if still open,
 *   3. otherwise the active tab of the current window — which then becomes the agent's
 *      current tab, so later calls stay on it even after the human switches tabs.
 *
 * Per-session mode: the server passes the MCP session id with every call (HTTP clients, and
 * stdio clients through `mcp-chrome stdio`, which opens an HTTP session), and every session
 * has its OWN agent tab, so two clients never drive each other's tab:
 *   - a call without tabId uses that session's tab; until the session has one, the tab the
 *     user is looking at (as before sessions), but never another session's tab or an unowned
 *     "MCP" group tab — then the tool fails with NO_SESSION_TAB_MESSAGE;
 *   - chrome_navigate with a url and no tabId never loads it in the user's tab: it opens the
 *     session's own. refresh / back / forward without tabId follow the rule above, except that
 *     a session whose tabs were all closed fails (NO_SESSION_NAV_TAB_MESSAGE) instead of
 *     falling back to the user's tab;
 *   - an explicit tabId still works for any tab (clients can hand tabs to each other);
 *   - a session works in a window of its own, opened unfocused the first time it needs a
 *     tab: its tab is the active tab of that window, so it renders whatever the human does
 *     with their own windows, and another session's chrome_switch_tab cannot hide it;
 *   - the tabs a session opened are closed when it ends, or after a grace period when the
 *     server no longer knows it (see session-sweep.ts); a new session does not inherit them
 *     unless it names one by tabId.
 * Without a session id (calls from the extension itself) the shared behaviour above applies.
 *
 * State lives in chrome.storage.session (survives service-worker restarts), mirrored into
 * chrome.storage.local so an extension reload (self-update) keeps it; it is dropped when the
 * browser restarts, because tab and window ids start over.
 */

import { forgetReported } from './browser/download-reported';

export const AGENT_GROUP_TITLE = 'MCP';
const AGENT_GROUP_COLOR = 'cyan';
const STORAGE_KEY = 'mcpAgentWorkspace';

/** Error text for a session-scoped call that has no tab yet. */
export const NO_SESSION_TAB_MESSAGE =
  'No tab for this session yet, and the tab in front belongs to another session: call chrome_navigate first or pass tabId (see get_windows_and_tabs).';

/** Error text for refresh / back / forward from a session whose own tabs have all been closed. */
export const NO_SESSION_NAV_TAB_MESSAGE =
  "The tabs this session worked in are closed, so it has none to refresh or move in history (the user's tab is left alone): call chrome_navigate with a url, or pass tabId (see get_windows_and_tabs).";

/** Sessions kept in storage; the oldest-used are forgotten first (their tabs are left alone). */
export const MAX_SESSIONS = 256;

interface SessionEntry {
  tabId?: number;
  /** The windows this session opened for itself (see openSessionTab); a session may own several. */
  windowIds?: number[];
  /** Tabs the session opened itself, oldest first: where "its tab" falls back to when it closes. */
  recent?: number[];
  used: number;
}

interface WorkspaceState {
  agentTabId?: number;
  sessions?: Record<string, SessionEntry>;
}

/**
 * The MCP session id travels with the call under this symbol key (not a string key): it is
 * copied by object spread, but never serialized into tool results or sent to a page.
 */
export const SESSION_KEY: unique symbol = Symbol.for('mcp-chrome.session');

/** Session id attached to a tool call's args, if any. */
export function sessionOf(args: unknown): string | undefined {
  const id = (args as any)?.[SESSION_KEY];
  return typeof id === 'string' && id ? id : undefined;
}

/** Copy of args that carries the session id. */
export function withSession<T extends object>(args: T, sessionId: string | undefined): T {
  if (!sessionId) return args;
  return { ...args, [SESSION_KEY]: sessionId };
}

let cache: WorkspaceState | null = null;
/** The load in progress, so concurrent first calls share one state object (and no update is lost). */
let loading: Promise<WorkspaceState> | null = null;

function loadState(): Promise<WorkspaceState> {
  if (cache) return Promise.resolve(cache);
  loading ??= (async () => {
    let state: WorkspaceState;
    try {
      const got = await chrome.storage.session.get(STORAGE_KEY);
      state = (got?.[STORAGE_KEY] as WorkspaceState) || (await recoverMirror());
    } catch {
      state = {};
    }
    // A saveState that ran meanwhile wins: it already holds the newer state.
    cache ??= state;
    return cache;
  })().finally(() => {
    loading = null;
  });
  return loading;
}

/**
 * The browser (re)started: tab and window ids start over, so every id remembered from the last
 * run may now name a different tab or window, including the user's own. Forget them all (the
 * mirror too); the tabs Chrome restored into an "MCP" group are handled as orphans by
 * session-sweep.ts.
 */
export async function resetForBrowserStart(): Promise<void> {
  cache = {};
  try {
    await chrome.storage.local.remove(STORAGE_KEY);
  } catch {
    // nothing to forget
  }
  await saveState({});
}

/**
 * chrome.storage.session is wiped when the extension reloads (an update without restarting Chrome),
 * so the state is mirrored into chrome.storage.local and read back from there when the session copy
 * is missing. After a browser restart the mirror is stale (tab ids are new): only what still exists
 * is kept (tabs that are open and in an "MCP" group, windows that are open).
 */
async function recoverMirror(): Promise<WorkspaceState> {
  try {
    const got = (await chrome.storage.local.get(STORAGE_KEY))?.[STORAGE_KEY] as
      | WorkspaceState
      | undefined;
    if (!got?.sessions) return {};
    const sessions: Record<string, SessionEntry> = {};
    for (const [id, e] of Object.entries(got.sessions)) {
      const recent: number[] = [];
      for (const t of e.recent ?? []) {
        const tab = await getTab(t);
        if (tab && (await isAgentGroupTab(tab))) recent.push(t);
      }
      const windowIds: number[] = [];
      for (const w of e.windowIds ?? []) if (await getWindow(w)) windowIds.push(w);
      if (!recent.length && !windowIds.length) continue;
      sessions[id] = {
        used: e.used,
        recent,
        windowIds,
        tabId:
          e.tabId !== undefined && recent.includes(e.tabId) ? e.tabId : recent[recent.length - 1],
      };
    }
    return { sessions };
  } catch {
    return {};
  }
}

async function saveState(state: WorkspaceState): Promise<void> {
  cache = state;
  try {
    await chrome.storage.session.set({ [STORAGE_KEY]: state });
  } catch {
    // storage.session unavailable: keep in memory only
  }
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
  } catch {
    // no mirror: an extension reload forgets the sessions' tabs
  }
}

/**
 * Change the state in place, then persist. The change itself has no await in it, so calls
 * that run concurrently (several sessions at once) cannot overwrite each other's entry.
 */
async function mutate(change: (state: WorkspaceState) => void): Promise<void> {
  const state = await loadState();
  change(state);
  await saveState(state);
}

/** Record that this session was used now and cap the table. */
function touchSession(state: WorkspaceState, sessionId: string): SessionEntry {
  const sessions = (state.sessions ??= {});
  const entry = (sessions[sessionId] ??= { used: 0 });
  entry.used = Date.now();
  const ids = Object.keys(sessions);
  if (ids.length > MAX_SESSIONS) {
    ids
      .sort((a, b) => sessions[a].used - sessions[b].used)
      .slice(0, ids.length - MAX_SESSIONS)
      .forEach((id) => delete sessions[id]);
  }
  return entry;
}

async function getTab(tabId: number | undefined): Promise<chrome.tabs.Tab | null> {
  if (typeof tabId !== 'number') return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

/** Groups titled "MCP" (there may be one per window). */
async function findAgentGroups(windowId?: number): Promise<chrome.tabGroups.TabGroup[]> {
  try {
    if (!chrome.tabGroups) return [];
    const query: chrome.tabGroups.QueryInfo = { title: AGENT_GROUP_TITLE };
    if (typeof windowId === 'number') query.windowId = windowId;
    return await chrome.tabGroups.query(query);
  } catch {
    return [];
  }
}

/** Remember the tab the agent (or the given session) is working in. */
export async function setAgentTab(tabId: number, sessionId?: string): Promise<void> {
  if (sessionId) {
    await mutate((state) => {
      touchSession(state, sessionId).tabId = tabId;
    });
    return;
  }
  const state = await loadState();
  if (state.agentTabId === tabId) return;
  await mutate((st) => {
    st.agentTabId = tabId;
  });
}

/**
 * Has the session ever had a tab (one it opened, or one it named by tabId)? Its record outlives
 * those tabs being closed, so this tells a session that has not started yet from one whose tabs
 * the user closed.
 */
export async function sessionHadTab(sessionId: string): Promise<boolean> {
  return !!(await loadState()).sessions?.[sessionId];
}

/** The session's own tab if it still exists; never anything else. */
async function getSessionTab(sessionId: string): Promise<chrome.tabs.Tab | null> {
  const state = await loadState();
  const entry = state.sessions?.[sessionId];
  if (!entry) return null;
  const tab = await getTab(entry.tabId);
  if (tab) return tab;
  // The current tab is gone: fall back to the latest tab the session opened that is still open.
  let fallback: chrome.tabs.Tab | null = null;
  const alive: number[] = [];
  for (const id of entry.recent ?? []) {
    const t = await getTab(id);
    if (t) {
      alive.push(id);
      fallback = t;
    }
  }
  if (entry.tabId !== undefined || alive.length !== (entry.recent ?? []).length) {
    await mutate((st) => {
      const e = st.sessions?.[sessionId];
      if (!e) return;
      e.recent = alive;
      if (e.tabId === entry.tabId) e.tabId = fallback?.id;
    });
  }
  return fallback;
}

/**
 * The agent's current tab if it still exists (see module doc for the order). With a
 * session id: only that session's own tab.
 */
export async function getAgentTab(sessionId?: string): Promise<chrome.tabs.Tab | null> {
  if (sessionId) return getSessionTab(sessionId);
  for (const group of await findAgentGroups()) {
    try {
      const [active] = await chrome.tabs.query({ active: true, windowId: group.windowId });
      if (active && active.groupId === group.id && typeof active.id === 'number') {
        await setAgentTab(active.id);
        return active;
      }
    } catch {
      // ignore
    }
  }
  const state = await loadState();
  const tab = await getTab(state.agentTabId);
  if (tab) return tab;
  if (state.agentTabId !== undefined) await mutate((st) => (st.agentTabId = undefined));
  return null;
}

/** Is this tab one of the agent's own (inside an MCP group)? */
export async function isAgentGroupTab(tab: chrome.tabs.Tab): Promise<boolean> {
  if (typeof tab.groupId !== 'number' || tab.groupId < 0) return false;
  try {
    const group = await chrome.tabGroups.get(tab.groupId);
    return group.title === AGENT_GROUP_TITLE;
  } catch {
    return false;
  }
}

/**
 * Close tabs the caller has already decided it may close. A tab that sits in an "MCP" group is taken out of
 * the group first: Chrome saves every tab group by itself and keeps a closed one (it syncs to the person's
 * Google account), so a session that comes and goes would leave a saved "MCP" group behind. Ungrouping the
 * tab first leaves no group to save. Tabs in a group of any other title, and tabs in no group, are closed as
 * they were. Ownership is the caller's business: this never decides which tabs may close.
 */
export async function closeAgentTabs(tabIds: number | number[]): Promise<void> {
  const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
  if (!ids.length) return;
  const inAgentGroup: number[] = [];
  for (const id of ids) {
    try {
      if (await isAgentGroupTab(await chrome.tabs.get(id))) inAgentGroup.push(id);
    } catch {
      // the tab is already gone: remove() below says so for the caller
    }
  }
  if (inAgentGroup.length && chrome.tabs.ungroup) {
    try {
      await chrome.tabs.ungroup(inAgentGroup);
    } catch (e) {
      console.warn('[AgentWorkspace] could not ungroup before closing', inAgentGroup, e);
    }
  }
  try {
    await chrome.tabs.remove(ids);
  } catch (e) {
    // remove() stops at the first tab that is gone, so some tabs can survive it. The "MCP" group is their
    // ownership mark (the sweeper only closes tabs in it): put the survivors back, or they would stay open
    // for good and pass for the person's own tabs.
    for (const id of inAgentGroup) {
      const tab = await chrome.tabs.get(id).catch(() => undefined);
      if (tab) await addToAgentGroup(tab);
    }
    throw e;
  }
}

/**
 * The tab the user is looking at (active tab of the last-focused normal window), for a session
 * that has no tab of its own yet: "read/screenshot/click the page I have open" keeps working as it
 * did before sessions. Never a tab another session works in, never an unowned "MCP" group tab.
 * It does not become the session's tab: the next call follows the user's active tab again, and
 * chrome_navigate opens the session's own window instead of navigating the user's tab.
 */
async function userActiveTab(sessionId: string): Promise<chrome.tabs.Tab | null> {
  let active: chrome.tabs.Tab | undefined;
  try {
    [active] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
      windowType: 'normal',
    });
  } catch {
    return null;
  }
  if (!active || typeof active.id !== 'number') return null;
  const owner = (await windowOwner(active.windowId)) ?? (await tabOwner(active.id));
  if (owner) return owner === sessionId ? active : null;
  if (await isAgentGroupTab(active)) return null;
  return active;
}

/**
 * Default tab for a call without tabId: MCP-group/agent tab, else the active tab.
 * With a session id: the session's own tab, else (no tab of its own yet) the tab the user is
 * looking at (see userActiveTab), never another session's tab.
 */
export async function resolveDefaultTab(sessionId?: string): Promise<chrome.tabs.Tab | null> {
  if (sessionId) return (await getSessionTab(sessionId)) ?? (await userActiveTab(sessionId));
  const agent = await getAgentTab();
  if (agent) return agent;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab =
    active ||
    (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((t) => t[0]));
  if (tab && typeof tab.id === 'number') {
    await setAgentTab(tab.id);
    return tab;
  }
  return null;
}

/** Put a tab into the "MCP" group of its window (creating the group if needed). */
export async function addToAgentGroup(tab: chrome.tabs.Tab): Promise<void> {
  if (typeof tab.id !== 'number' || !chrome.tabs.group) return;
  try {
    const [existing] = await findAgentGroups(tab.windowId);
    if (existing) {
      if (tab.groupId !== existing.id)
        await chrome.tabs.group({ tabIds: tab.id, groupId: existing.id });
      return;
    }
    const groupId = await chrome.tabs.group({
      tabIds: tab.id,
      createProperties: { windowId: tab.windowId },
    });
    await chrome.tabGroups.update(groupId, {
      title: AGENT_GROUP_TITLE,
      color: AGENT_GROUP_COLOR as any,
      collapsed: false,
    });
  } catch (e) {
    console.warn('[AgentWorkspace] could not group tab', tab.id, e);
  }
}

/**
 * Open a new BACKGROUND tab for the agent in the "MCP" group of the last-focused normal
 * window (never activates it, never focuses the window) and make it the agent's tab.
 */
export async function openAgentTab(url: string, sessionId?: string): Promise<chrome.tabs.Tab> {
  if (sessionId) return openSessionTab(url, sessionId);
  let windowId: number | undefined;
  const [existingGroup] = await findAgentGroups();
  if (existingGroup) windowId = existingGroup.windowId;
  if (windowId === undefined) {
    try {
      const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      windowId = win?.id;
    } catch {
      windowId = undefined;
    }
  }
  let tab: chrome.tabs.Tab;
  if (windowId === undefined) {
    const win = await chrome.windows.create({ url, focused: false });
    tab = win?.tabs?.[0] as chrome.tabs.Tab;
    if (!tab?.id) throw new Error('Failed to open a window for the agent');
  } else {
    tab = await chrome.tabs.create({ url, windowId, active: false });
  }
  await addToAgentGroup(tab);
  if (typeof tab.id === 'number') await setAgentTab(tab.id, sessionId);
  return (await getTab(tab.id)) || tab;
}

/**
 * For a stop call from a session: the one captured tab that is the session's (explicit tabId,
 * else its own tab), or undefined. A session never ends another session's capture.
 */
export async function sessionCaptureTab(
  args: unknown,
  captured: number[],
): Promise<number | undefined> {
  const sessionId = sessionOf(args);
  if (!sessionId) return undefined;
  const explicit = (args as any)?.tabId;
  const id = typeof explicit === 'number' ? explicit : (await getAgentTab(sessionId))?.id;
  return id !== undefined && captured.includes(id) ? id : undefined;
}

export const NO_SESSION_CAPTURE_MESSAGE =
  'No network capture for this session: it has none running on its own tab (pass tabId to stop a specific one).';

async function getWindow(windowId: number | undefined): Promise<chrome.windows.Window | null> {
  if (typeof windowId !== 'number') return null;
  try {
    return await chrome.windows.get(windowId);
  } catch {
    return null;
  }
}

/**
 * Open a tab for a session. The first one opens a window of the session's own — normal type,
 * NOT focused, so the human's active tab and focus stay where they are — and puts its tab in
 * that window's "MCP" group. Later tabs of the session open in the same window and become
 * its active tab (the tab it works in is always the one that renders). If the session's
 * window was closed, a new one is opened.
 */
export function openSessionTab(
  url: string,
  sessionId: string,
  opts: SessionWindowOptions = {},
): Promise<chrome.tabs.Tab> {
  // One at a time per session, so two calls of the same session cannot open two windows.
  const run = (sessionLocks.get(sessionId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => openSessionTabNow(url, sessionId, opts));
  sessionLocks.set(sessionId, run);
  const release = () => {
    if (sessionLocks.get(sessionId) === run) sessionLocks.delete(sessionId);
  };
  run.then(release, release);
  return run;
}

const sessionLocks = new Map<string, Promise<unknown>>();

export interface SessionWindowOptions {
  /** Open a new window of the session even if it already has one. */
  newWindow?: boolean;
  width?: number;
  height?: number;
  /** Focus the new window (default: not focused). */
  focused?: boolean;
  /** Open the tab in this window when it is one of the session's own windows. */
  windowId?: number;
}

async function openSessionTabNow(
  url: string,
  sessionId: string,
  opts: SessionWindowOptions = {},
): Promise<chrome.tabs.Tab> {
  const state = await loadState();
  // The most recent window of the session that still exists.
  let own: chrome.windows.Window | null = null;
  const ownIds = state.sessions?.[sessionId]?.windowIds ?? [];
  if (typeof opts.windowId === 'number' && ownIds.includes(opts.windowId)) {
    own = await getWindow(opts.windowId);
  }
  for (const id of own ? [] : [...ownIds].reverse()) {
    own = await getWindow(id);
    if (own) break;
  }
  let tab: chrome.tabs.Tab | undefined;
  let windowId: number | undefined;
  const wantNew =
    opts.newWindow === true || typeof opts.width === 'number' || typeof opts.height === 'number';
  if (!wantNew && own?.id !== undefined && own.state !== 'minimized') {
    windowId = own.id;
    tab = await chrome.tabs.create({ url, windowId, active: true });
  } else {
    const win = await chrome.windows.create({
      url,
      focused: opts.focused === true,
      type: 'normal',
      ...(typeof opts.width === 'number' ? { width: opts.width } : {}),
      ...(typeof opts.height === 'number' ? { height: opts.height } : {}),
    });
    windowId = win?.id;
    tab = win?.tabs?.[0];
    // Some window managers ignore the size at creation: ask again, so a requested size is honoured.
    if (
      win?.id !== undefined &&
      (typeof opts.width === 'number' || typeof opts.height === 'number')
    ) {
      const upd: chrome.windows.UpdateInfo = {};
      if (typeof opts.width === 'number' && win.width !== opts.width) upd.width = opts.width;
      if (typeof opts.height === 'number' && win.height !== opts.height) upd.height = opts.height;
      if (Object.keys(upd).length) await chrome.windows.update(win.id, upd).catch(() => undefined);
    }
  }
  if (!tab || typeof tab.id !== 'number')
    throw new Error('Failed to open a window for the session');
  await addToAgentGroup(tab);
  const tabId = tab.id;
  await mutate((st) => {
    const entry = touchSession(st, sessionId);
    entry.tabId = tabId;
    entry.recent = [...(entry.recent ?? []), tabId].slice(-64);
    if (windowId !== undefined && !(entry.windowIds ?? []).includes(windowId)) {
      entry.windowIds = [...(entry.windowIds ?? []), windowId].slice(-32);
    }
  });
  return (await getTab(tabId)) || tab;
}

/** The session that opened this window, if any (used to keep sessions off each other's windows). */
export async function windowOwner(windowId: number | undefined): Promise<string | undefined> {
  if (typeof windowId !== 'number') return undefined;
  const sessions = (await loadState()).sessions ?? {};
  return Object.keys(sessions).find((id) => (sessions[id].windowIds ?? []).includes(windowId));
}

/** Every tab that belongs to the session: those it opened (still open) and the MCP-group tabs of its windows. */
export async function sessionOwnedTabs(sessionId: string): Promise<chrome.tabs.Tab[]> {
  const entry = (await loadState()).sessions?.[sessionId];
  const out = new Map<number, chrome.tabs.Tab>();
  for (const id of entry?.recent ?? []) {
    const t = await getTab(id);
    if (t?.id !== undefined) out.set(t.id, t);
  }
  for (const w of entry?.windowIds ?? []) {
    try {
      for (const t of await chrome.tabs.query({ windowId: w })) {
        if (t.id !== undefined && (await isAgentGroupTab(t))) out.set(t.id, t);
      }
    } catch {
      // window gone
    }
  }
  return Array.from(out.values());
}

/**
 * Of tabs found by URL, only the agent's own: the session's own tabs for a session, any tab
 * in an "MCP" group otherwise. A tab the user is working in is never reused by URL.
 */
export async function agentOwnedTabs(
  tabs: chrome.tabs.Tab[],
  sessionId?: string,
): Promise<chrome.tabs.Tab[]> {
  const own = sessionId ? new Set((await sessionOwnedTabs(sessionId)).map((t) => t.id)) : null;
  const out: chrome.tabs.Tab[] = [];
  for (const t of tabs) {
    if (own ? own.has(t.id) : await isAgentGroupTab(t)) out.push(t);
  }
  return out;
}

/**
 * A minimized window does not render, so nothing can be captured from it. If the window is the
 * session's OWN (never a window of the user), bring it back to normal without asking for focus.
 * Returns true when it had to be restored.
 */
export async function showSessionWindow(sessionId: string, tabId: number): Promise<boolean> {
  try {
    const tab = await getTab(tabId);
    if (!tab || (await windowOwner(tab.windowId)) !== sessionId) return false;
    const win = await getWindow(tab.windowId);
    if (win?.id === undefined || win.state !== 'minimized') return false;
    await chrome.windows.update(win.id, { state: 'normal' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------------ session lifecycle

/** Ids of the sessions the extension knows about. */
export async function knownSessionIds(): Promise<string[]> {
  return Object.keys((await loadState()).sessions ?? {});
}

/**
 * Tabs the session opened itself (not tabs it merely addressed by tabId) that are still open and
 * still in an "MCP" group. This is all the sweeper is allowed to close for a session: a tab the
 * user dragged elsewhere, or one outside the group, is never touched.
 */
export async function sessionOpenedTabs(sessionId: string): Promise<chrome.tabs.Tab[]> {
  const entry = (await loadState()).sessions?.[sessionId];
  const out: chrome.tabs.Tab[] = [];
  for (const id of entry?.recent ?? []) {
    const t = await getTab(id);
    if (t && (await isAgentGroupTab(t))) out.push(t);
  }
  return out;
}

/** Forget a session's record (its tabs are not touched here). */
export async function forgetSession(sessionId: string): Promise<void> {
  await mutate((st) => {
    if (st.sessions) delete st.sessions[sessionId];
  });
  await forgetReported(sessionId);
}

/** When the session last did something that touches the workspace (ms), if it has a record. */
export async function sessionLastUsed(sessionId: string): Promise<number | undefined> {
  return (await loadState()).sessions?.[sessionId]?.used;
}

/** Which session lists this tab among the tabs it opened (if any). */
export async function tabOwner(tabId: number): Promise<string | undefined> {
  const sessions = (await loadState()).sessions ?? {};
  return Object.keys(sessions).find((id) => (sessions[id].recent ?? []).includes(tabId));
}

/** Make the session the owner of the tab: it leaves any other session's list and joins this one's. */
export async function adoptTab(sessionId: string, tabId: number): Promise<void> {
  await mutate((st) => {
    for (const [id, e] of Object.entries(st.sessions ?? {})) {
      if (id !== sessionId && e.recent?.includes(tabId)) {
        e.recent = e.recent.filter((t) => t !== tabId);
        if (e.tabId === tabId) e.tabId = undefined;
      }
    }
    const entry = touchSession(st, sessionId);
    if (!(entry.recent ?? []).includes(tabId))
      entry.recent = [...(entry.recent ?? []), tabId].slice(-64);
  });
}
