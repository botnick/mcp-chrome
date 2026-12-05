import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  CallToolResult,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import nativeMessagingHostInstance from '../native-messaging-host';
import { NativeMessageType, TOOL_SCHEMAS } from 'chrome-mcp-shared';

export const setupTools = (server: Server) => {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOL_SCHEMAS] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    handleToolCall(request.params.name, request.params.arguments || {}),
  );
};

const errorResult = (text: string): CallToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
});

/** Where `savePng: true` screenshots land. Written by this process: no browser Save dialog. */
const SCREENSHOT_DIR =
  process.env.CHROME_MCP_SCREENSHOT_DIR || join(homedir(), 'Downloads', 'chrome-mcp');

async function saveFile(file: { filename?: string; base64?: string }): Promise<string> {
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  const path = join(
    SCREENSHOT_DIR,
    basename(String(file.filename || `screenshot_${Date.now()}.png`)),
  );
  await writeFile(path, Buffer.from(String(file.base64 || ''), 'base64'));
  return path;
}

/**
 * Image tools return `{ base64Data, mimeType, ...info, saveFile? }` as one JSON text block.
 * Re-emit that as native MCP image content (the client sees a picture, not megabytes of
 * base64 text) followed by a one-line text block with the remaining info.
 */
async function promoteImages(result: CallToolResult): Promise<CallToolResult> {
  if (!result || !Array.isArray(result.content)) return result;
  const content: CallToolResult['content'] = [];
  for (const block of result.content) {
    if (block?.type === 'text' && /"(base64Data|saveFile)"/.test(block.text)) {
      try {
        const { base64Data, mimeType, saveFile: file, ...info } = JSON.parse(block.text);
        if (typeof base64Data === 'string' && base64Data) {
          content.push({ type: 'image', data: base64Data, mimeType: mimeType || 'image/png' });
        }
        if (file?.base64) {
          try {
            info.savedTo = await saveFile(file);
          } catch (e: any) {
            info.saveError = e?.message || String(e);
          }
        }
        if (Object.keys(info).length) content.push({ type: 'text', text: JSON.stringify(info) });
        continue;
      } catch {
        // not JSON — keep as text
      }
    }
    content.push(block);
  }
  return { ...result, content };
}

const handleToolCall = async (name: string, args: any): Promise<CallToolResult> => {
  try {
    const response = await nativeMessagingHostInstance.sendRequestToExtensionAndWait(
      { name, args },
      NativeMessageType.CALL_TOOL,
      120000, // long tasks like profiling
    );
    if (response.status === 'success') return await promoteImages(response.data);
    return errorResult(`Error calling tool: ${response.error}`);
  } catch (error: any) {
    return errorResult(`Error calling tool: ${error.message}`);
  }
};
