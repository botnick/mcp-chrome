/**
 * Trusted keyboard input through CDP Input.dispatchKeyEvent.
 *
 * Each key press is exactly one keyDown (carrying `text` when it produces a character, which
 * makes Chrome emit keypress/beforeinput/input itself) and one keyUp. Never combine that with
 * Input.insertText for the same character — that is what made other forks type everything twice.
 */
import { cdpSessionManager } from '@/utils/cdp-session-manager';

interface KeyDef {
  key: string;
  code?: string;
  keyCode?: number;
  text?: string;
}

const MOD_ALT = 1;
const MOD_CTRL = 2;
const MOD_META = 4;
const MOD_SHIFT = 8;

const MODIFIERS: Record<string, { bit: number; def: KeyDef }> = {
  alt: { bit: MOD_ALT, def: { key: 'Alt', code: 'AltLeft', keyCode: 18 } },
  option: { bit: MOD_ALT, def: { key: 'Alt', code: 'AltLeft', keyCode: 18 } },
  ctrl: { bit: MOD_CTRL, def: { key: 'Control', code: 'ControlLeft', keyCode: 17 } },
  control: { bit: MOD_CTRL, def: { key: 'Control', code: 'ControlLeft', keyCode: 17 } },
  meta: { bit: MOD_META, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  cmd: { bit: MOD_META, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  command: { bit: MOD_META, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  win: { bit: MOD_META, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  windows: { bit: MOD_META, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  super: { bit: MOD_META, def: { key: 'Meta', code: 'MetaLeft', keyCode: 91 } },
  shift: { bit: MOD_SHIFT, def: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 } },
};

const NAMED_KEYS: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  del: { key: 'Delete', code: 'Delete', keyCode: 46 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
};
for (let i = 1; i <= 12; i++)
  NAMED_KEYS[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

/** Definition for a single printable character. */
function charDef(ch: string): KeyDef {
  if (/^[a-z]$/i.test(ch)) {
    const up = ch.toUpperCase();
    return { key: ch, code: `Key${up}`, keyCode: up.charCodeAt(0), text: ch };
  }
  if (/^[0-9]$/.test(ch))
    return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
  if (ch === ' ') return NAMED_KEYS.space;
  if (ch === '\n' || ch === '\r') return NAMED_KEYS.enter;
  if (ch === '\t') return NAMED_KEYS.tab;
  return { key: ch, text: ch };
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent || '');
/** On macOS, Cmd shortcuts only edit text when the editing command is passed explicitly. */
const MAC_COMMANDS: Record<string, string> = {
  a: 'selectAll',
  c: 'copy',
  x: 'cut',
  v: 'paste',
  z: 'undo',
};

export interface ParsedChord {
  modifiers: Array<{ bit: number; def: KeyDef }>;
  main: KeyDef;
}

/** Parse "Ctrl+Shift+A", "Enter", "a", "Shift". Returns null for anything else. */
export function parseChord(token: string): ParsedChord | null {
  const raw = token.trim();
  if (!raw) return null;
  // Allow "+" as the main key ("Ctrl++" or "+").
  const parts =
    raw === '+'
      ? ['+']
      : raw.endsWith('++')
        ? [...raw.slice(0, -2).split('+'), '+']
        : raw.split('+');
  const modifiers: ParsedChord['modifiers'] = [];
  let main: KeyDef | null = null;
  for (const partRaw of parts) {
    const part = partRaw.trim();
    const lower = part.toLowerCase();
    if (MODIFIERS[lower] && parts.length > 1) {
      modifiers.push(MODIFIERS[lower]);
      continue;
    }
    if (main) return null; // two main keys
    if (NAMED_KEYS[lower]) main = NAMED_KEYS[lower];
    else if (MODIFIERS[lower])
      main = MODIFIERS[lower].def; // "Shift" alone
    else if ([...part].length === 1) main = charDef(part);
    else return null;
  }
  if (!main) return null;
  return { modifiers, main };
}

type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;

async function pressParsed(send: Send, chord: ParsedChord): Promise<void> {
  let mask = 0;
  for (const m of chord.modifiers) {
    mask |= m.bit;
    await send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: m.def.key,
      code: m.def.code,
      windowsVirtualKeyCode: m.def.keyCode,
      modifiers: mask,
    });
  }
  const { main } = chord;
  // Ctrl/Alt/Meta chords never insert text; Shift upper-cases letters.
  let text = main.text;
  if (mask & (MOD_CTRL | MOD_ALT | MOD_META)) text = undefined;
  else if (text && mask & MOD_SHIFT && /^[a-z]$/.test(text)) text = text.toUpperCase();
  const down: Record<string, unknown> = {
    type: text ? 'keyDown' : 'rawKeyDown',
    key: text && /^[a-zA-Z]$/.test(text) ? text : main.key,
    code: main.code,
    windowsVirtualKeyCode: main.keyCode,
    modifiers: mask,
  };
  if (text) {
    down.text = text;
    down.unmodifiedText = text;
  }
  if (IS_MAC && mask === MOD_META && main.text && MAC_COMMANDS[main.text.toLowerCase()]) {
    down.commands = [MAC_COMMANDS[main.text.toLowerCase()]];
  } else if (IS_MAC && mask === (MOD_META | MOD_SHIFT) && main.text?.toLowerCase() === 'z') {
    down.commands = ['redo'];
  }
  await send('Input.dispatchKeyEvent', down);
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: down.key,
    code: main.code,
    windowsVirtualKeyCode: main.keyCode,
    modifiers: mask,
  });
  for (const m of [...chord.modifiers].reverse()) {
    mask &= ~m.bit;
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: m.def.key,
      code: m.def.code,
      windowsVirtualKeyCode: m.def.keyCode,
      modifiers: mask,
    });
  }
}

/** Long strings go through one Input.insertText instead of 2 events per character. */
const INSERT_TEXT_THRESHOLD = 200;

export function sendFor(tabId: number): Send {
  return (method, params) => cdpSessionManager.sendCommand(tabId, method, params);
}

/** Type literal text: one keyDown(text)+keyUp per character; newlines press Enter. */
export async function typeText(send: Send, text: string): Promise<void> {
  if ([...text].length > INSERT_TEXT_THRESHOLD && !/[\r\n\t]/.test(text)) {
    await send('Input.insertText', { text });
    return;
  }
  for (const ch of text) {
    await pressParsed(send, { modifiers: [], main: charDef(ch) });
  }
}

/** Press one chord/key; throws on an unparseable token. */
export async function pressKey(send: Send, token: string): Promise<void> {
  const parsed = parseChord(token);
  if (!parsed) throw new Error(`Invalid key or key combination: "${token}"`);
  await pressParsed(send, parsed);
}

/**
 * chrome_keyboard semantics: comma-separated items; each is a key/chord ("Enter",
 * "Ctrl+A", "a") or, when it is not a key name, literal text to type ("Hello World").
 * Returns how many items were fully sent (for honest partial-failure reporting).
 */
export async function sendKeySequence(
  send: Send,
  keys: string,
  delayMs: number,
  onItemDone?: (item: string, kind: 'key' | 'text') => void,
): Promise<void> {
  // Keep raw items: a text item like " world" must keep its leading space.
  const items = keys.split(',').filter((k) => k.trim().length > 0);
  for (let i = 0; i < items.length; i++) {
    const raw = items[i];
    const item = raw.trim();
    const parsed = parseChord(item);
    if (parsed) {
      await pressParsed(send, parsed);
      onItemDone?.(item, 'key');
    } else if (!item.includes('+')) {
      // Drop only the single space that follows a separating comma ("Hello, world" style).
      const text = i > 0 && raw.startsWith(' ') ? raw.slice(1) : raw;
      await typeText(send, text);
      onItemDone?.(item, 'text');
    } else {
      throw new Error(`Invalid key combination: "${item}"`);
    }
    if (delayMs > 0 && i < items.length - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
}
