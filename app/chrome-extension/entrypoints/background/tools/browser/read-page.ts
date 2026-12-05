import { createErrorResponse, ToolResult } from '@/common/tool-handler';
import { BaseBrowserToolExecutor } from '../base-browser';
import { TOOL_NAMES } from '@/common/tools';
import { TOOL_MESSAGE_TYPES } from '@/common/message-types';
import { ERROR_MESSAGES } from '@/common/constants';
import { isTimeoutError } from '../tool-guards';

const TREE_TIMEOUT_MS = 15000;
const DEGRADED_DEPTH = 12;
const DEGRADED_TIMEOUT_MS = 10000;

interface ReadPageStats {
  processed: number;
  included: number;
  durationMs: number;
}

interface ReadPageParams {
  filter?: 'interactive'; // when omitted, return all visible elements
  depth?: number; // maximum DOM depth to traverse (0 = root only)
  refId?: string; // focus on subtree rooted at this refId
  tabId?: number; // target existing tab id
  windowId?: number; // when no tabId, pick active tab from this window
}

class ReadPageTool extends BaseBrowserToolExecutor {
  readonly name = TOOL_NAMES.BROWSER.READ_PAGE;

  // Execute read page
  async execute(args: ReadPageParams): Promise<ToolResult> {
    const { filter, depth, refId } = args || {};

    // Validate refId parameter
    const focusRefId = typeof refId === 'string' ? refId.trim() : '';
    if (refId !== undefined && !focusRefId) {
      return createErrorResponse(
        `${ERROR_MESSAGES.INVALID_PARAMETERS}: refId must be a non-empty string`,
      );
    }

    // Validate depth parameter
    const requestedDepth = depth === undefined ? undefined : Number(depth);
    if (requestedDepth !== undefined && (!Number.isInteger(requestedDepth) || requestedDepth < 0)) {
      return createErrorResponse(
        `${ERROR_MESSAGES.INVALID_PARAMETERS}: depth must be a non-negative integer`,
      );
    }

    // Track if user explicitly controlled the output (skip sparse heuristics)
    const userControlled = requestedDepth !== undefined || !!focusRefId;

    try {
      const findQuery = typeof (args as any)?.find === 'string' ? (args as any).find.trim() : '';

      const tab = await this.resolveTab(args);
      if (!tab.id)
        return createErrorResponse(ERROR_MESSAGES.TAB_NOT_FOUND + ': Active tab has no ID');

      // Inject helper in ISOLATED world to enable chrome.runtime messaging
      // Inject into all frames to support same-origin iframe operations
      await this.injectContentScript(
        tab.id,
        ['inject-scripts/accessibility-tree-helper.js'],
        false,
        'ISOLATED',
        true,
      );

      // Ask the MAIN frame's helper for the tree: after the all-frames injection every frame
      // has a listener, and an unaddressed message may be answered by an iframe first.
      const tabId = tab.id;
      const askTree = (depthOverride: number | undefined, timeoutMs: number) =>
        this.sendMessageToTab(
          tabId,
          {
            action: TOOL_MESSAGE_TYPES.GENERATE_ACCESSIBILITY_TREE,
            filter: filter || null,
            depth: depthOverride,
            refId: focusRefId || undefined,
          },
          0,
          timeoutMs,
        );
      let resp: any;
      let degradedNote = '';
      try {
        resp = await askTree(requestedDepth, TREE_TIMEOUT_MS);
      } catch (e) {
        // Huge DOMs can outlast the budget: retry once with a shallow walk, unless the
        // caller pinned depth/refId (then the timeout error is the honest answer).
        if (!isTimeoutError(e) || userControlled) throw e;
        resp = await askTree(DEGRADED_DEPTH, DEGRADED_TIMEOUT_MS);
        degradedNote = ` · truncated to depth ${DEGRADED_DEPTH} (full walk timed out; use refId to drill in)`;
      }

      // Evaluate tree result and decide whether to fallback
      const treeOk = resp && resp.success === true;
      const pageContent: string =
        resp && typeof resp.pageContent === 'string' ? resp.pageContent : '';

      // Extract stats from response
      const stats: ReadPageStats | null =
        treeOk && resp?.stats
          ? {
              processed: resp.stats.processed ?? 0,
              included: resp.stats.included ?? 0,
              durationMs: resp.stats.durationMs ?? 0,
            }
          : null;

      const lines = pageContent
        ? pageContent.split('\n').filter((l: string) => l.trim().length > 0).length
        : 0;
      const refCount = Array.isArray(resp?.refMap) ? resp.refMap.length : 0;

      // Skip sparse heuristics when user explicitly controls output
      const isSparse = !userControlled && lines < 10 && refCount < 3;

      // Helper to convert elements array to pageContent format
      const formatElementsAsPageContent = (elements: any[]): string => {
        const out: string[] = [];
        for (const e of elements || []) {
          const type = typeof e?.type === 'string' && e.type ? e.type : 'element';
          const rawText = typeof e?.text === 'string' ? e.text.trim() : '';
          const text =
            rawText.length > 0
              ? ` "${rawText.replace(/\s+/g, ' ').slice(0, 100).replace(/"/g, '\\"')}"`
              : '';
          const selector =
            typeof e?.selector === 'string' && e.selector ? ` selector="${e.selector}"` : '';
          // No coordinates: they would be viewport CSS px, not screenshot pixels, and a model
          // would feed them back to chrome_computer as image coordinates. Use the selector.
          out.push(`- ${type}${text}${selector}`);
          if (out.length >= 150) break;
        }
        return out.join('\n');
      };

      // Normal path: return the tree as plain text (no JSON envelope — escaped newlines,
      // repeated tips and zeroed fields cost tokens on every call).
      if (treeOk && (!isSparse || findQuery)) {
        const vp = resp.viewport || {};
        let body = pageContent;
        let head = `viewport ${vp.width}x${vp.height} · ${refCount} refs${degradedNote}`;
        if (findQuery) {
          const q = findQuery.toLowerCase();
          const hits = pageContent
            .split('\n')
            .filter((l: string) => l.toLowerCase().includes(q))
            .map((l: string) => l.trim());
          head += ` · find "${findQuery}": ${hits.length} match${hits.length === 1 ? '' : 'es'}`;
          body = hits.slice(0, 50).join('\n');
          if (hits.length > 50) body += `\n… ${hits.length - 50} more`;
        }
        return {
          content: [{ type: 'text', text: `${head}\n${body}` }],
          isError: false,
        };
      }

      // When refId is explicitly provided, do not fallback (refs are frame-local and may expire)
      if (focusRefId) {
        return createErrorResponse(resp?.error || `refId "${focusRefId}" not found or expired`);
      }

      // When user explicitly controls depth, do not override with fallback heuristics
      if (requestedDepth !== undefined) {
        return createErrorResponse(resp?.error || 'Failed to generate accessibility tree');
      }

      // Fallback path: try interactive-elements-helper.js once
      try {
        await this.injectContentScript(tab.id, ['inject-scripts/interactive-elements-helper.js']);
        const fallback = await this.sendMessageToTab(
          tab.id,
          { action: TOOL_MESSAGE_TYPES.GET_INTERACTIVE_ELEMENTS, includeCoordinates: false },
          0,
        );

        if (fallback && fallback.success && Array.isArray(fallback.elements)) {
          // Sparse/failed tree: list interactive elements once, as plain text.
          const reason = treeOk ? 'sparse tree' : resp?.error || 'tree failed';
          const body = formatElementsAsPageContent(fallback.elements);
          const head = `fallback: ${fallback.elements.length} interactive elements (${reason})`;
          return {
            content: [
              {
                type: 'text',
                text: pageContent ? `${head}\n${pageContent}\n${body}` : `${head}\n${body}`,
              },
            ],
            isError: false,
          };
        }
      } catch (fallbackErr) {
        console.warn('read_page fallback failed:', fallbackErr);
      }

      // If we reach here, both tree (usable) and fallback failed
      return createErrorResponse(
        treeOk
          ? 'Accessibility tree is too sparse and fallback failed'
          : resp?.error || 'Failed to generate accessibility tree and fallback failed',
      );
    } catch (error) {
      console.error('Error in read page tool:', error);
      return createErrorResponse(
        `Error generating accessibility tree: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export const readPageTool = new ReadPageTool();
