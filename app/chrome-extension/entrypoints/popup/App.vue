<template>
  <main class="pop" :data-state="state">
    <header class="top">
      <div class="brand">
        <svg class="mark" viewBox="0 0 16 16" aria-hidden="true">
          <path class="mark-o" d="M8 1.6 14.4 8 8 14.4 1.6 8Z" />
          <path class="mark-i" d="M8 5.4 10.6 8 8 10.6 5.4 8Z" />
        </svg>
        <span class="name">Chrome MCP</span>
        <span class="ver">{{ version }}</span>
      </div>
      <button
        v-if="state === 'on' || state === 'warn'"
        class="quiet"
        :disabled="busy"
        @click="toggle"
      >
        Disconnect
      </button>
    </header>

    <section class="hero" aria-live="polite">
      <div class="line">
        <h1 class="word">{{ label }}</h1>
        <span class="ms">
          <template v-if="latency !== null">{{ latency }}<small> ms</small></template>
          <small v-else class="code">{{
            { wait: '···', on: '—', warn: 'no reply', off: 'no host' }[state]
          }}</small>
        </span>
      </div>
      <p class="hint">{{ hint }}</p>
      <div class="trace" aria-hidden="true">
        <span
          v-for="(c, i) in cells"
          :key="i === cells.length - 1 ? 'n' + samples : i"
          :class="{ nil: c.nil, new: i === cells.length - 1 && !c.nil }"
          >{{ c.ch }}</span
        >
      </div>
    </section>

    <button v-if="state === 'off'" class="connect" :disabled="busy" @click="toggle">
      {{ busy ? 'Connecting…' : 'Connect bridge' }}
    </button>
    <button
      v-else
      class="field"
      :class="{ done: copied }"
      :disabled="state === 'wait'"
      :title="'Copy MCP config for ' + endpoint"
      @click="copy"
    >
      <code>{{ endpoint }}</code>
      <span class="act">{{ copied ? 'Copied' : 'Copy config' }}</span>
    </button>
  </main>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { NativeMessageType } from 'chrome-mcp-shared';
import { BACKGROUND_MESSAGE_TYPES } from '@/common/message-types';

type Health = {
  connected?: boolean;
  portConnected?: boolean;
  bridgeHealthy?: boolean;
  autoConnectEnabled?: boolean;
};

const WIDTH = 28; // braille cells; each cell holds two samples
const health = ref<Health>({});
const port = ref(12306);
const latency = ref<number | null>(null);
const history = ref<(number | null)[]>([]);
const samples = ref(0);
const busy = ref(false);
const copied = ref(false);
const checked = ref(false);
const version = 'v' + (chrome.runtime.getManifest?.().version ?? '');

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
  () => ({ wait: 'Checking', on: 'Connected', warn: 'Degraded', off: 'Offline' })[state.value],
);
const hint = computed(
  () =>
    ({
      wait: 'Looking for the local bridge…',
      on: 'Agents can drive this browser.',
      warn: 'Port is open, but the server is not answering.',
      off: 'The local bridge is not running.',
    })[state.value],
);
const endpoint = computed(() => `127.0.0.1:${port.value}/mcp`);

// Braille bar chart: two samples per glyph, 0–4 dots filled from the bottom.
const L = [0, 0x40, 0x44, 0x46, 0x47];
const R = [0, 0x80, 0xa0, 0xb0, 0xb8];
const cells = computed(() => {
  const h = history.value;
  const seen = h.filter((v): v is number => v != null);
  const lo = Math.min(...seen);
  const span = Math.max(6, Math.max(...seen) - lo);
  const lvl = (v: number | null | undefined) =>
    v == null ? 0 : 1 + Math.min(3, Math.round((3 * (v - lo)) / span));
  const out: { ch: string; nil: boolean }[] = [];
  for (let i = 0; i < WIDTH; i++) {
    const a = h[h.length - 2 * (WIDTH - i)];
    const b = h[h.length - 2 * (WIDTH - i) + 1];
    const la = lvl(a);
    const lb = lvl(b);
    const nil = la === 0 && lb === 0;
    out.push({ ch: String.fromCharCode(0x2800 + (nil ? 0xc0 : L[la] | R[lb])), nil });
  }
  return out;
});

function record(v: number | null) {
  history.value = [...history.value.slice(1 - 2 * WIDTH), v];
  samples.value++;
}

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
    latency.value = null;
  }
  record(latency.value);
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

let copyTimer: ReturnType<typeof setTimeout> | undefined;
async function copy() {
  const cfg = {
    mcpServers: { 'chrome-mcp': { type: 'http', url: `http://${endpoint.value}` } },
  };
  await navigator.clipboard.writeText(JSON.stringify(cfg, null, 2));
  copied.value = true;
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => (copied.value = false), 1600);
}

let timer: ReturnType<typeof setInterval>;
onMounted(() => {
  poll();
  timer = setInterval(poll, 2500);
});
onUnmounted(() => {
  clearInterval(timer);
  clearTimeout(copyTimer);
});
</script>

<style>
:root {
  --bg: #121418;
  --raise: #181b20;
  --line: #262a31;
  --ink: #e8ebf0;
  --dim: #868d98;
  --faint: #3a3f48;
  --acc: #5eeaff;
  --acc-ink: #04161b;
  --warn: #f2bf62;
  --bad: #ff7d88;
  --mono: ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace;
  color-scheme: dark;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f4f5f7;
    --raise: #ffffff;
    --line: #dfe2e7;
    --ink: #14171c;
    --dim: #5e6672;
    --faint: #c9cdd4;
    --acc: #0a8aa3;
    --warn: #a8700f;
    --bad: #cf3446;
    color-scheme: light;
  }
}
* {
  box-sizing: border-box;
  margin: 0;
}
body {
  width: 320px;
  background: var(--bg);
  color: var(--ink);
  font:
    13px/1.4 -apple-system,
    BlinkMacSystemFont,
    'SF Pro Text',
    system-ui,
    sans-serif;
  -webkit-font-smoothing: antialiased;
}
button {
  font: inherit;
  color: inherit;
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
}
button:disabled {
  cursor: default;
}
button:focus-visible {
  outline: 2px solid var(--acc);
  outline-offset: 2px;
}

.pop {
  --c: var(--dim);
  padding: 14px 16px 16px;
}
.pop[data-state='on'] {
  --c: var(--acc);
}
.pop[data-state='warn'] {
  --c: var(--warn);
}
.pop[data-state='off'] {
  --c: var(--bad);
}

/* header */
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 22px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 7px;
}
.mark {
  width: 15px;
  height: 15px;
}
.mark-o {
  fill: none;
  stroke: var(--acc);
  stroke-width: 1.5;
  stroke-linejoin: round;
}
.mark-i {
  fill: var(--acc);
  transform-origin: 8px 8px;
  animation: breathe 3.6s ease-in-out infinite;
}
.name {
  font-weight: 600;
  font-size: 13px;
  letter-spacing: -0.01em;
}
.ver {
  font: 11px var(--mono);
  color: var(--dim);
  opacity: 0.8;
}
.quiet {
  font-size: 12px;
  color: var(--dim);
  padding: 2px 6px;
  margin-right: -6px;
  border-radius: 5px;
  transition: color 0.15s;
}
.quiet:hover:not(:disabled) {
  color: var(--ink);
}

/* hero */
.hero {
  margin: 18px 0 16px;
}
.line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}
.word {
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.025em;
  line-height: 1.1;
  color: var(--ink);
}
.ms {
  font: 15px var(--mono);
  color: var(--c);
  font-variant-numeric: tabular-nums;
}
.ms small {
  font-size: 11px;
  color: var(--dim);
}
.ms .code {
  font-size: 12px;
  color: var(--c);
}
.hint {
  margin-top: 4px;
  font-size: 12px;
  color: var(--dim);
}
.trace {
  margin-top: 14px;
  display: flex;
  font: 18px/1 var(--mono);
  letter-spacing: -2px;
  color: var(--c);
  height: 18px;
  overflow: hidden;
}
.trace .nil {
  color: var(--faint);
}
.trace .new {
  animation: blip 0.5s ease-out;
}

/* actions */
.field {
  position: relative;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  height: 38px;
  padding: 0 12px;
  border-radius: 9px;
  background: var(--raise);
  border: 1px solid var(--line);
  transition:
    border-color 0.15s,
    transform 0.12s;
}
.field code {
  font: 12px var(--mono);
  color: var(--ink);
}
.field .act {
  font-size: 12px;
  font-weight: 500;
  color: var(--acc);
}
.field:hover:not(:disabled),
.field.done {
  border-color: color-mix(in srgb, var(--acc) 55%, var(--line));
}
.field:active:not(:disabled),
.connect:active:not(:disabled) {
  transform: scale(0.985);
}
.field:disabled {
  opacity: 0.45;
}
.field::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    100deg,
    transparent 30%,
    color-mix(in srgb, var(--acc) 22%, transparent) 50%,
    transparent 70%
  );
  transform: translateX(-100%);
  opacity: 0;
  pointer-events: none;
}
.field.done::after {
  animation: glint 0.7s ease-out;
}
.connect {
  width: 100%;
  height: 38px;
  border-radius: 9px;
  background: #5eeaff;
  color: var(--acc-ink);
  font-weight: 600;
  transition:
    opacity 0.15s,
    transform 0.12s;
}
.connect:hover:not(:disabled) {
  opacity: 0.9;
}
.connect:disabled {
  opacity: 0.5;
}

@keyframes breathe {
  50% {
    opacity: 0.35;
    transform: scale(0.8);
  }
}
@keyframes blip {
  from {
    opacity: 0;
  }
}
@keyframes glint {
  0% {
    transform: translateX(-100%);
    opacity: 1;
  }
  100% {
    transform: translateX(100%);
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  *,
  *::after {
    animation: none !important;
    transition: none !important;
  }
}
</style>
