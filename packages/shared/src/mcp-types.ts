/**
 * The few MCP shapes this repo uses, declared locally so neither the extension nor the
 * shared package depends on @modelcontextprotocol/sdk (and its server-side dependency tree).
 */
export interface Tool {
  name: string;
  description?: string;
  inputSchema: { type: 'object'; properties?: Record<string, unknown>; required?: string[] };
  [key: string]: unknown;
}

export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface CallToolResult {
  content: Array<TextContent | ImageContent>;
  isError?: boolean;
  [key: string]: unknown;
}
