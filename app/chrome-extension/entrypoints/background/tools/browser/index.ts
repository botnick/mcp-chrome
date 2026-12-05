// Every tool exposed over MCP (one per entry in TOOL_SCHEMAS). The network-capture backends
// (network-capture-debugger.ts, network-capture-web-request.ts) are internal to
// networkCaptureTool and are deliberately not exported here.
export { navigateTool, closeTabsTool, switchTabTool } from './common';
export { windowTool } from './window';
export { screenshotTool } from './screenshot';
export { webFetcherTool } from './web-fetcher';
export { clickTool, fillTool } from './interaction';
export { elementPickerTool } from './element-picker';
export { networkRequestTool } from './network-request';
export { networkCaptureTool } from './network-capture';
export { keyboardTool } from './keyboard';
export { historyTool } from './history';
export { bookmarkSearchTool, bookmarkAddTool, bookmarkDeleteTool } from './bookmark';
export { javascriptTool } from './javascript';
export { consoleTool } from './console';
export { fileUploadTool } from './file-upload';
export { readPageTool } from './read-page';
export { computerTool } from './computer';
export { handleDialogTool } from './dialog';
export { handleDownloadTool } from './download';
export {
  performanceStartTraceTool,
  performanceStopTraceTool,
  performanceAnalyzeInsightTool,
} from './performance';
export { gifRecorderTool } from './gif-recorder';
