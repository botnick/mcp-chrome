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
 * Per-session mode: when the server passes an MCP session id (HTTP clients), every session
 * has its OWN agent tab, so two clients never drive each other's tab:
 *   - a call without tabId uses that session's tab and nothing else (no "active tab of the
 *     MCP group", no active tab of the window) — if the session has none yet, the tool
 *     fails with NO_SESSION_TAB_MESSAGE, except chrome_navigate which opens one;
 *   - an explicit tabId still works for any tab (clients can hand tabs to each other);
 *   - a session that vanished (evicted, expired, server restart) leaves its tabs where they
 *     are: they are never closed for it, and a new session does not inherit them.
 * Without a session id (stdio) the shared behaviour above is unchanged.
 *
 * State lives in chrome.storage.session so it survives service-worker restarts but not a
 * browser restart.
 */

export const AGENT_GROUP_TITLE = 'MCP';
const AGENT_GROUP_COLOR = 'cyan';
const STORAGE_KEY = 'mcpAgentWorkspace';

/** Error text for a session-scoped call that has no tab yet. */
export const NO_SESSION_TAB_MESSAGE =
  'No tab for this session: call chrome_navigate first or pass tabId (see get_windows_and_tabs).';

/** Sessions kept in storage; the oldest-used are forgotten first (their tabs are left alone). */
export const MAX_SESSIONS = 256;

interface SessionEntry {
  tabId?: number;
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

async function loadState(): Promise<WorkspaceState> {
  if (cache) return cache;
  try {
    const got = await chrome.storage.session.get(STORAGE_KEY);
    cache = (got?.[STORAGE_KEY] as WorkspaceState) || {};
  } catch {
    cache = {};
  }
  return cache;
}

async function saveState(state: WorkspaceState): Promise<void> {
  cache = state;
  try {
    await chrome.storage.session.set({ [STORAGE_KEY]: state });
  } catch {
    // storage.session unavailable: keep in memory only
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

/** The session's own tab if it still exists; never anything else. */
async function getSessionTab(sessionId: string): Promise<chrome.tabs.Tab | null> {
  const state = await loadState();
  const entry = state.sessions?.[sessionId];
  if (!entry) return null;
  const tab = await getTab(entry.tabId);
  if (tab) return tab;
  if (entry.tabId !== undefined) {
    await mutate((st) => {
      const e = st.sessions?.[sessionId];
      if (e && e.tabId === entry.tabId) e.tabId = undefined;
    });
  }
  return null;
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
 * Default tab for a call without tabId: MCP-group/agent tab, else the active tab.
 * With a session id: the session's own tab, or null (never the human's active tab).
 */
export async function resolveDefaultTab(sessionId?: string): Promise<chrome.tabs.Tab | null> {
  if (sessionId) return getSessionTab(sessionId);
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
