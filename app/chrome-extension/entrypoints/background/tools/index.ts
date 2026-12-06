import { createErrorResponse } from '@/common/tool-handler';
import type { ToolResult } from '@/common/tool-handler';
import { ERROR_MESSAGES } from '@/common/constants';
import { TOOL_SCHEMAS, type ToolName } from '@/common/tools';
import * as browserTools from './browser';
import { callEnded, callStarted } from '../self-update';
import { claimIfOrphan } from '../session-sweep';
import { shouldSettle, waitForSettle } from './settle';
import { normalizeTargetArgs, toolBudgetMs, withTimeout, TimeoutError } from './tool-guards';
import {
  NO_SESSION_TAB_MESSAGE,
  resolveDefaultTab,
  setAgentTab,
  showSessionWindow,
  withSession,
} from './agent-workspace';

type BrowserTool = (typeof browserTools)[keyof typeof browserTools];

/**
 * Compile-time check (run by `pnpm run compile` in CI): every tool in TOOL_SCHEMAS has an
 * implementation exported from ./browser. A missing one fails type checking with its name.
 */
type MissingTools = Exclude<ToolName, BrowserTool['name']>;
const allSchemasImplemented: [MissingTools] extends [never] ? true : MissingTools = true;
void allSchemasImplemented;

/** Only tools that have a schema (i.e. are exposed over MCP) are callable. */
const implementations = new Map<string, BrowserTool>(
  Object.values(browserTools).map((tool) => [tool.name, tool]),
);
const toolsMap = new Map<string, BrowserTool>();
for (const { name } of TOOL_SCHEMAS) {
  const tool = implementations.get(name);
  if (tool) toolsMap.set(name, tool);
}

/**
 * Tool call parameter interface
 */
export interface ToolCallParam {
  name: string;
  args: any;
  /** MCP session of the caller (HTTP clients); absent for stdio and the extension's own UI. */
  sessionId?: string;
}

/**
 * Tools that act on one tab and accept `tabId`. Without tabId/windowId they get the agent's
 * default tab (agent-workspace) injected here, so every tool resolves "which tab" the same
 * way and the result can tell the model which tab it was.
 */
function wantsDefaultTab(name: string, args: any): boolean {
  if (args?.tabId !== undefined || args?.windowId !== undefined) return false;
  switch (name) {
    case 'chrome_screenshot':
    case 'chrome_read_page':
    case 'chrome_click_element':
    case 'chrome_fill_or_select':
    case 'chrome_keyboard':
    case 'chrome_computer':
    case 'chrome_javascript':
    case 'chrome_upload_file':
    case 'chrome_handle_dialog':
    case 'chrome_request_element_selection':
    case 'chrome_network_request':
    case 'performance_start_trace':
    case 'performance_stop_trace':
    case 'performance_analyze_insight':
      return true;
    case 'chrome_console':
    case 'chrome_get_web_content':
      return !args?.url;
    case 'chrome_network_capture':
      return args?.action === 'start' && !args?.url;
    case 'chrome_gif_recorder':
      return ['start', 'auto_start', 'capture'].includes(String(args?.action || ''));
    default:
      return false;
  }
}

/** Tools whose explicit tabId makes that tab the agent's current tab. */
const SETS_AGENT_TAB = new Set([
  'chrome_navigate',
  'chrome_switch_tab',
  'chrome_read_page',
  'chrome_click_element',
  'chrome_fill_or_select',
  'chrome_keyboard',
  'chrome_computer',
  'chrome_screenshot',
  'chrome_javascript',
  'chrome_upload_file',
]);

/** Tell the model which tab was used, so it can pass tabId explicitly next time. */
function annotateTabId(result: ToolResult, tabId: number): ToolResult {
  const block = result?.content?.[0] as { type?: string; text?: string } | undefined;
  if (!block || block.type !== 'text' || typeof block.text !== 'string') return result;
  const text = block.text.trim();
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj.tabId === undefined) {
        const next = { tabId, ...obj };
        return {
          ...result,
          content: [{ type: 'text', text: JSON.stringify(next) }, ...result.content.slice(1)],
        };
      }
    } catch {
      // not JSON: fall through
    }
    return result;
  }
  return {
    ...result,
    content: [{ type: 'text', text: `tabId ${tabId} · ${block.text}` }, ...result.content.slice(1)],
  };
}

/**
 * Handle tool execution.
 * - tabId/windowId/frameId given as numeric strings are coerced; junk is rejected.
 * - Tab-scoped tools without tabId act on the agent's own tab (agent-workspace); for a
 *   caller with a session id that is the session's own tab, and when it has none the call
 *   fails instead of touching someone else's tab.
 * - execute() runs under a per-call deadline (see toolBudgetMs) so one hung call cannot
 *   hold the bridge until the server's 120s timeout. The post-action settle wait runs
 *   after it with its own 4s wall-clock cap (settle.ts), outside the budget.
 */
const runCallTool = async (param: ToolCallParam) => {
  const tool = toolsMap.get(param.name);
  if (!tool) {
    return createErrorResponse(`Tool ${param.name} not found`);
  }

  let args: any;
  let defaultedTabId: number | undefined;
  const sessionId =
    typeof param.sessionId === 'string' && param.sessionId ? param.sessionId : undefined;
  try {
    args = withSession(normalizeTargetArgs(param.args ?? {}), sessionId);
    if (wantsDefaultTab(param.name, args)) {
      const tab = await resolveDefaultTab(sessionId);
      if (tab && typeof tab.id === 'number') {
        defaultedTabId = tab.id;
        args = { ...args, tabId: tab.id };
      } else if (sessionId) {
        // A session never falls back to a tab that is not its own.
        return createErrorResponse(NO_SESSION_TAB_MESSAGE);
      }
    }
    // The session's own window may have been minimized by the user: it cannot render like that.
    if (sessionId && typeof args?.tabId === 'number') {
      await showSessionWindow(sessionId, args.tabId);
      // A tab named by tabId that the sweeper was about to close as an orphan becomes this session's.
      await claimIfOrphan(sessionId, args.tabId);
    }
  } catch (error) {
    return createErrorResponse(error instanceof Error ? error.message : String(error));
  }

  try {
    const budget = toolBudgetMs(param.name, args);
    const work = Promise.resolve(tool.execute(args)) as Promise<ToolResult>;
    let result =
      budget === null
        ? await work
        : await withTimeout(
            work,
            budget,
            () =>
              new TimeoutError(
                `${param.name} did not finish within its ${Math.round(budget / 1000)}s per-call budget and was abandoned ` +
                  '(it may still complete in the background). The page may be hung: check it with chrome_screenshot, ' +
                  'reload it with chrome_navigate refresh=true, or call get_windows_and_tabs.',
              ),
          );
    if (!result?.isError) {
      if (shouldSettle(param.name, args)) await waitForSettle(args);
      if (defaultedTabId !== undefined) {
        result = annotateTabId(result, defaultedTabId);
      } else if (typeof args?.tabId === 'number' && SETS_AGENT_TAB.has(param.name)) {
        await setAgentTab(args.tabId, sessionId);
      }
    }
    return result;
  } catch (error) {
    console.error(`Tool execution failed for ${param.name}:`, error);
    return createErrorResponse(
      error instanceof Error ? error.message : ERROR_MESSAGES.TOOL_EXECUTION_FAILED,
    );
  }
};

/** Run a tool call; the self-updater counts it so it never reloads the extension in the middle of one. */
export const handleCallTool = async (param: ToolCallParam) => {
  callStarted();
  try {
    return await runCallTool(param);
  } finally {
    callEnded();
  }
};
