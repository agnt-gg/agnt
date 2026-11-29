import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const here = path.join(process.cwd(), 'src/canvas/widgets');
const stream = fs.readFileSync(path.resolve(here, '../../components/browser/BrowserStreamView.vue'), 'utf8');
const native = fs.readFileSync(path.join(here, 'BrowserNativeView.vue'), 'utf8');
const toolbar = fs.readFileSync(path.resolve(here, '../../components/browser/BrowserToolbar.vue'), 'utf8');
const keys = fs.readFileSync(path.resolve(here, '../../components/browser/streamKeys.js'), 'utf8');

describe('Browser surface usability contract', () => {
  it('renders the same visible browser chrome in native and streamed modes', () => {
    expect(stream).toContain("import BrowserToolbar from './BrowserToolbar.vue'");
    expect(native).toContain("import BrowserToolbar from './BrowserToolbar.vue'");
    for (const label of ['Back', 'Forward', 'Reload', 'Address']) {
      expect(toolbar).toContain(`aria-label="${label}"`);
    }
    expect(toolbar).toContain('flex-direction: row');
    expect(toolbar).toContain('flex-wrap: nowrap');
  });

  it('does not hide typing behind a watching-mode gate', () => {
    expect(stream).not.toContain('canInteract');
    expect(stream).not.toContain('interact-toggle');
    // .stop: keys typed into the page must not reach host shortcuts (the
    // chat's PageUp/PageDown scroller, fullscreen's Escape).
    expect(stream).toContain("@keydown.stop=\"onKey\"");
    expect(stream).toContain("@keyup.stop=\"onKey\"");
    // Every key but a paste chord still has its local default cancelled.
    expect(stream).toContain('if (isPasteChord(event)) return;\n  event.preventDefault();');
    expect(keys).toContain("text: event.key");
  });

  it('pastes the user\'s clipboard into the page rather than forwarding a keystroke', () => {
    expect(stream).toContain("@paste.prevent.stop=\"onPaste\"");
    expect(stream).toContain("sendInput('Input.insertText', { text })");
  });

  it('implements native back, forward, reload and address navigation', () => {
    expect(native).toContain('view().goBack()');
    expect(native).toContain('view().goForward()');
    expect(native).toContain('view()?.reload()');
    expect(native).toContain('view()?.loadURL(url)');
  });

  it('implements streamed controls through the authenticated browser route', () => {
    expect(stream).toContain('/browser-agent/control');
    expect(stream).toContain("const goBack = () => command('back')");
    expect(stream).toContain("const goForward = () => command('forward')");
    expect(stream).toContain("const reload = () => command('reload')");
    expect(stream).toContain("const navigate = (url) => command('navigate', url)");
  });
});
