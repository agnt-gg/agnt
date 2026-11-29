const NAMED_KEYS = {
  Enter: { vk: 13, text: '\r' },
  Tab: { vk: 9 },
  Escape: { vk: 27 },
  Backspace: { vk: 8 },
  Delete: { vk: 46 },
  ArrowUp: { vk: 38 },
  ArrowDown: { vk: 40 },
  ArrowLeft: { vk: 37 },
  ArrowRight: { vk: 39 },
  PageUp: { vk: 33 },
  PageDown: { vk: 34 },
  Home: { vk: 36 },
  End: { vk: 35 },
  Space: { vk: 32, text: ' ' },
};
const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MODIFIER_ALIASES = { ctrl: 'Control', control: 'Control', alt: 'Alt', option: 'Alt', shift: 'Shift', meta: 'Meta', cmd: 'Meta', command: 'Meta', win: 'Meta' };

/**
 * Parse "Control+Shift+t", "Enter", "a", "F5" into one CDP key event spec.
 * Chords are what real tasks need (select all, new tab, save) and were the
 * first thing missing when the key list was fixed at thirteen names.
 */
export function parseKeyChord(chord) {
  const parts = String(chord || '').split('+').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('press needs a key, e.g. "Enter" or "Control+a".');
  let modifiers = 0;
  const keyPart = parts.pop();
  for (const m of parts) {
    const canon = MODIFIER_ALIASES[m.toLowerCase()];
    if (!canon) throw new Error(`Unknown modifier "${m}". Use Control, Alt, Shift, Meta.`);
    modifiers |= MODIFIER_BITS[canon];
  }
  const canonicalKey = Object.keys(NAMED_KEYS).find((k) => k.toLowerCase() === keyPart.toLowerCase());
  if (canonicalKey) {
    const spec = NAMED_KEYS[canonicalKey];
    return { key: canonicalKey, code: canonicalKey, vk: spec.vk, text: modifiers ? undefined : spec.text, modifiers };
  }
  const fn = /^F(\d{1,2})$/i.exec(keyPart);
  if (fn && Number(fn[1]) >= 1 && Number(fn[1]) <= 12) {
    return { key: `F${fn[1]}`, code: `F${fn[1]}`, vk: 111 + Number(fn[1]), modifiers };
  }
  if (keyPart.length === 1) {
    const ch = keyPart;
    const upper = ch.toUpperCase();
    const vk = /[A-Z0-9]/.test(upper) ? upper.charCodeAt(0) : 0;
    const shifted = modifiers & MODIFIER_BITS.Shift ? upper : ch;
    return {
      key: shifted,
      code: /[A-Z]/.test(upper) ? `Key${upper}` : (/[0-9]/.test(upper) ? `Digit${upper}` : ''),
      vk,
      // Text only when the chord would produce a character (no Control/Alt/Meta).
      text: (modifiers & ~MODIFIER_BITS.Shift) ? undefined : shifted,
      modifiers,
    };
  }
  throw new Error(`Unsupported key "${keyPart}". Use a named key (${Object.keys(NAMED_KEYS).join(', ')}), F1-F12, a single character, or a chord like Control+a.`);
}
