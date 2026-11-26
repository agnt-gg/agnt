// KEYBOARD INPUT ON THE STREAM CANVAS.
//
// Paste used to be forwarded as a raw Ctrl+V keystroke, so the remote browser
// pasted from its own, empty clipboard and nothing appeared. Paste chords now
// stay local and their text is inserted; every other key is still forwarded.
import { describe, it, expect } from 'vitest';
import {
  isPasteChord, pastedText, keyEventParams, modifierBits,
} from './streamKeys.js';

const key = (overrides) => ({
  type: 'keydown', key: 'v', code: 'KeyV', keyCode: 86, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...overrides,
});

describe('paste chords stay local', () => {
  it.each([
    ['Ctrl+V', { ctrlKey: true }],
    ['Cmd+V', { metaKey: true }],
    ['Ctrl+Shift+V', { ctrlKey: true, shiftKey: true, key: 'V' }],
    ['Shift+Insert', { shiftKey: true, key: 'Insert', code: 'Insert', keyCode: 45 }],
  ])('%s is a paste', (_name, overrides) => {
    expect(isPasteChord(key(overrides))).toBe(true);
    expect(isPasteChord(key({ ...overrides, type: 'keyup' }))).toBe(true);
  });

  it.each([
    ['a plain v', {}],
    ['Ctrl+C', { ctrlKey: true, key: 'c', code: 'KeyC', keyCode: 67 }],
    ['AltGr+V, which types a character on some layouts', { ctrlKey: true, altKey: true }],
    ['a bare Insert', { key: 'Insert', code: 'Insert', keyCode: 45 }],
  ])('%s is not', (_name, overrides) => {
    expect(isPasteChord(key(overrides))).toBe(false);
  });
});

describe('the pasted text', () => {
  it('is the plain text the paste event carries', () => {
    const event = { clipboardData: { getData: (type) => (type === 'text/plain' ? 'line one\nline two' : '') } };
    expect(pastedText(event)).toBe('line one\nline two');
  });

  it('is empty when the clipboard holds no text', () => {
    expect(pastedText({ clipboardData: { getData: () => '' } })).toBe('');
    expect(pastedText({})).toBe('');
  });
});

describe('every other key is forwarded unchanged', () => {
  it('a printable key carries its character', () => {
    expect(keyEventParams(key({}))).toEqual({
      type: 'keyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 0, text: 'v', unmodifiedText: 'v',
    });
  });

  it('a shortcut is a raw key with its modifiers and no character', () => {
    const params = keyEventParams(key({ ctrlKey: true, key: 'c', code: 'KeyC', keyCode: 67 }));
    expect(params.type).toBe('rawKeyDown');
    expect(params.modifiers).toBe(2);
    expect(params).not.toHaveProperty('text');
  });

  it('a release is a keyUp', () => {
    expect(keyEventParams(key({ type: 'keyup' })).type).toBe('keyUp');
  });

  it('packs modifiers the way CDP expects', () => {
    expect(modifierBits({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
  });
});
