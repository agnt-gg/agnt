/**
 * Studio and AGNT One are both layout choices; Studio is the default for anyone who has not chosen.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_UI_MODE, resolveUiMode, UI_MODE_LABELS } from '@/services/uiMode.js';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const terminal = fs.readFileSync(path.resolve(here, '../../canvas/Terminal.vue'), 'utf8');

describe('AGNT One or Studio', () => {
  it('Studio is the default for anyone who has not chosen; a saved One choice wins', () => {
    expect(DEFAULT_UI_MODE).toBe('studio');
    expect(resolveUiMode({ explicit: null })).toBe('studio');
    expect(resolveUiMode({ explicit: 'focused' })).toBe('focused');
    expect(resolveUiMode({ explicit: 'studio' })).toBe('studio');
    expect(UI_MODE_LABELS.focused).toBe('AGNT One');
  });
  it('Terminal mounts Studio\'s canvas frame for studio and One otherwise, and Ctrl+Shift+S switches', () => {
    expect(terminal).toMatch(/frames = \{ focused: markRaw\(OneShell\), studio: markRaw\(CanvasScreen\) \}/);
    expect(terminal).toMatch(/isUiModeToggleKey/);
    // In Studio the full screen always mounts (One's pages only apply in One).
    expect(terminal).toMatch(/isOne\.value && focusedLocation\(/);
  });
});
