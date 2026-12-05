/**
 * Wait for the page to settle after an action (click / type / key / computer action):
 * 1) if the action started a navigation, wait for the tab to finish loading (cap 8s);
 * 2) then wait until the DOM has been quiet for 150ms (cap 3s).
 * Inspired by chrome-devtools-mcp's WaitForHelper. Best-effort: never throws.
 */
const QUIET_MS = 150;
const DOM_CAP_MS = 3000;
const NAV_CAP_MS = 8000;

async function resolveTabId(tabId?: number, windowId?: number): Promise<number | undefined> {
  if (typeof tabId === 'number') return tabId;
  const [tab] = await chrome.tabs.query(
    typeof windowId === 'number'
      ? { active: true, windowId }
      : { active: true, lastFocusedWindow: true },
  );
  return tab?.id;
}

async function waitForLoad(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.status === 'complete') return;
  await new Promise<void>((resolve) => {
    const done = () => {
      chrome.tabs.onUpdated.removeListener(onUpd);
      clearTimeout(t);
      resolve();
    };
    const onUpd = (id: number, info: chrome.tabs.TabChangeInfo) => {
      if (id === tabId && info.status === 'complete') done();
    };
    const t = setTimeout(done, NAV_CAP_MS);
    chrome.tabs.onUpdated.addListener(onUpd);
  });
}

export async function waitForSettle(args: any): Promise<void> {
  try {
    const tabId = await resolveTabId(args?.tabId, args?.windowId);
    if (tabId === undefined) return;
    await new Promise((r) => setTimeout(r, 60)); // let a click-triggered navigation register
    await waitForLoad(tabId);
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      args: [QUIET_MS, DOM_CAP_MS],
      func: (quiet: number, cap: number) =>
        new Promise<void>((resolve) => {
          let timer = setTimeout(finish, quiet);
          const hard = setTimeout(finish, cap);
          const mo = new MutationObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(finish, quiet);
          });
          mo.observe(document, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
          function finish() {
            mo.disconnect();
            clearTimeout(timer);
            clearTimeout(hard);
            resolve();
          }
        }),
    });
  } catch {
    // restricted page, tab closed, etc. — settling is best-effort
  }
}

const ACTION_TOOLS = new Set(['chrome_click_element', 'chrome_fill_or_select', 'chrome_keyboard']);
const PASSIVE_COMPUTER_ACTIONS = new Set(['screenshot', 'zoom', 'wait', 'hover', 'resize_page']);

export function shouldSettle(name: string, args: any): boolean {
  if (ACTION_TOOLS.has(name)) return true;
  if (name === 'chrome_computer') return !PASSIVE_COMPUTER_ACTIONS.has(String(args?.action || ''));
  return false;
}
