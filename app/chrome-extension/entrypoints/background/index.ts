import { initNativeHostListener } from './native-host';

/**
 * Lean background: native-host bridge + MCP tool execution only.
 */
export default defineBackground(() => {
  initNativeHostListener();
});
