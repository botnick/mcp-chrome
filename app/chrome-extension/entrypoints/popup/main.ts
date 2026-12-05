import { createApp } from 'vue';
import { NativeMessageType } from '@/common/message-types';
import App from './App.vue';

void chrome.runtime.sendMessage({ type: NativeMessageType.ENSURE_NATIVE }).catch(() => {});
createApp(App).mount('#app');
