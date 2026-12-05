<template>
  <main class="pop" :data-state="state">
    <header>
      <div class="brand">
        <span class="mark">◆</span>
        <span>Chrome MCP</span>
      </div>
      <span class="pill"><i class="dot" />{{ label }}</span>
    </header>

    <section class="card">
      <div class="row">
        <span class="k">endpoint</span>
        <code class="v">127.0.0.1:{{ port }}/mcp</code>
      </div>
      <div class="row">
        <span class="k">bridge</span>
        <span class="v">{{
          health.bridgeHealthy ? 'round-trip ok' : health.portConnected ? 'no round-trip' : '—'
        }}</span>
      </div>
      <div class="row">
        <span class="k">latency</span>
        <span class="v">{{ latency !== null ? latency + ' ms' : '—' }}</span>
      </div>
    </section>

    <div class="actions">
      <button class="primary" :disabled="state !== 'on'" @click="copy">
        {{ copied ? 'Copied ✓' : 'Copy MCP config' }}
      </button>
      <button class="ghost" :disabled="busy" @click="toggle">
        {{ state === 'off' ? 'Connect' : 'Disconnect' }}
      </button>
    </div>
  </main>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { NativeMessageType } from 'chrome-mcp-shared';
import { BACKGROUND_MESSAGE_TYPES } from '@/common/message-types';

type Health = { connected?: boolean; portConnected?: boolean; bridgeHealthy?: boolean };

const health = ref<Health>({});
const port = ref(12306);
const latency = ref<number | null>(null);
const busy = ref(false);
const copied = ref(false);
const checked = ref(false);

const state = computed(() =>
  !checked.value
    ? 'wait'
    : health.value.connected
      ? 'on'
      : health.value.portConnected
        ? 'warn'
        : 'off',
);
const label = computed(
  () => ({ wait: 'checking', on: 'connected', warn: 'degraded', off: 'offline' })[state.value],
);

async function poll() {
  const t0 = performance.now();
  try {
    health.value =
      (await chrome.runtime.sendMessage({ type: NativeMessageType.PING_NATIVE })) || {};
    latency.value = health.value.connected ? Math.round(performance.now() - t0) : null;
    const s = await chrome.runtime.sendMessage({
      type: BACKGROUND_MESSAGE_TYPES.GET_SERVER_STATUS,
    });
    if (s?.serverStatus?.port) port.value = s.serverStatus.port;
  } catch {
    health.value = {};
  }
  checked.value = true;
}

async function toggle() {
  busy.value = true;
  try {
    const type =
      state.value === 'off'
        ? NativeMessageType.CONNECT_NATIVE
        : NativeMessageType.DISCONNECT_NATIVE;
    await chrome.runtime.sendMessage({ type, port: port.value });
    setTimeout(poll, 600);
  } finally {
    busy.value = false;
  }
}

async function copy() {
  const cfg = {
    mcpServers: { 'chrome-mcp': { type: 'http', url: `http://127.0.0.1:${port.value}/mcp` } },
  };
  await navigator.clipboard.writeText(JSON.stringify(cfg, null, 2));
  copied.value = true;
  setTimeout(() => (copied.value = false), 1400);
}

let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  poll();
  timer = setInterval(poll, 2500);
});
onUnmounted(() => clearInterval(timer));
</script>

<style>
:root {
  --bg: #0d0f14;
  --card: #151922;
  --line: #232835;
  --text: #e2e8f0;
  --muted: #7c8698;
  --acc: #5eeaff;
  --ok: #39e58c;
  --warn: #ffc45c;
  --off: #ff5c70;
  color-scheme: dark;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f7f8fa;
    --card: #fff;
    --line: #e5e8ee;
    --text: #121620;
    --muted: #6b7385;
    --acc: #0891b2;
    --ok: #10a35a;
    color-scheme: light;
  }
}
* {
  box-sizing: border-box;
  margin: 0;
}
body {
  width: 300px;
  background: var(--bg);
  color: var(--text);
  font:
    13px/1.4 -apple-system,
    BlinkMacSystemFont,
    'SF Pro Text',
    system-ui,
    sans-serif;
}
.pop {
  padding: 14px;
  display: grid;
  gap: 12px;
  --c: var(--muted);
}
.pop[data-state='on'] {
  --c: var(--ok);
}
.pop[data-state='warn'] {
  --c: var(--warn);
}
.pop[data-state='off'] {
  --c: var(--off);
}

header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.mark {
  color: var(--acc);
  font-size: 12px;
  animation: breathe 3s ease-in-out infinite;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 99px;
  font-size: 11.5px;
  color: var(--c);
  background: color-mix(in srgb, var(--c) 12%, transparent);
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--c);
  box-shadow: 0 0 0 0 var(--c);
  animation: ping 2s ease-out infinite;
}
.pop[data-state='off'] .dot {
  animation: none;
}

.card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 4px 12px;
}
.row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 0;
}
.row + .row {
  border-top: 1px solid var(--line);
}
.k {
  color: var(--muted);
  font-size: 12px;
}
.v {
  font:
    12px ui-monospace,
    'SF Mono',
    Menlo,
    monospace;
  color: var(--text);
}

.actions {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 8px;
}
button {
  font: inherit;
  font-weight: 500;
  border-radius: 8px;
  padding: 8px 12px;
  cursor: pointer;
  border: 1px solid transparent;
  transition:
    transform 0.12s,
    background 0.15s,
    opacity 0.15s;
}
button:active:not(:disabled) {
  transform: scale(0.97);
}
button:disabled {
  opacity: 0.4;
  cursor: default;
}
.primary {
  background: var(--acc);
  color: #06121a;
}
.primary:hover:not(:disabled) {
  filter: brightness(1.08);
}
.ghost {
  background: transparent;
  color: var(--muted);
  border-color: var(--line);
}
.ghost:hover:not(:disabled) {
  color: var(--text);
  border-color: var(--muted);
}

@keyframes ping {
  0% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--c) 60%, transparent);
  }
  100% {
    box-shadow: 0 0 0 7px transparent;
  }
}
@keyframes breathe {
  50% {
    opacity: 0.45;
  }
}
@media (prefers-reduced-motion: reduce) {
  * {
    animation: none !important;
  }
}
</style>
