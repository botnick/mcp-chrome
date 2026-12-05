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
 * One shared workspace (no per-client leases). State lives in chrome.storage.session so
 * it survives service-worker restarts but not a browser restart.
 */

export const AGENT_GROUP_TITLE = 'MCP';
const AGENT_GROUP_COLOR = 'cyan';
const STORAGE_KEY = 'mcpAgentWorkspace';

interface WorkspaceState {
  agentTabId?: number;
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

/** Remember the tab the agent is working in. */
export async function setAgentTab(tabId: number): Promise<void> {
  const state = await loadState();
  if (state.agentTabId === tabId) return;
  await saveState({ ...state, agentTabId: tabId });
}

/** The agent's current tab if it still exists (see module doc for the order). */
export async function getAgentTab(): Promise<chrome.tabs.Tab | null> {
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
  if (state.agentTabId !== undefined) await saveState({ ...state, agentTabId: undefined });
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

/** Default tab for a call without tabId: MCP-group/agent tab, else the active tab. */
export async function resolveDefaultTab(): Promise<chrome.tabs.Tab | null> {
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
export async function openAgentTab(url: string): Promise<chrome.tabs.Tab> {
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
  if (typeof tab.id === 'number') await setAgentTab(tab.id);
  return (await getTab(tab.id)) || tab;
}
