import { createApp } from 'vue';
import { NativeMessageType } from 'chrome-mcp-shared';
import App from './App.vue';

void chrome.runtime.sendMessage({ type: NativeMessageType.ENSURE_NATIVE }).catch(() => {});
createApp(App).mount('#app');
