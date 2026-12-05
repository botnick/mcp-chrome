import { MessageTarget } from '@/common/message-types';
import { handleGifMessage } from './gif-encoder';
import { initKeepalive } from './rr-keepalive';

// Offscreen document: SW keepalive heartbeat + GIF encoding (for chrome_gif_recorder).
initKeepalive();

chrome.runtime.onMessage.addListener((message: any, _sender, sendResponse) => {
  if (message?.target !== MessageTarget.Offscreen) return;
  if (handleGifMessage(message, sendResponse)) return true;
  sendResponse({ error: `Unknown message type: ${message?.type}` });
});
