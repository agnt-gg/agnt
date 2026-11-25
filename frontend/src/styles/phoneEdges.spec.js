/**
 * Phone rules that keep components inside the screen, pinned at the source (jsdom cannot measure
 * layout). Each was measured on a 390px and a 360px phone with a real account: before it, the
 * named component ran past the screen edge, was cut mid-word, or covered the page.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(src, path), 'utf8');
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const media = (css, query) => {
  const at = css.indexOf(`@media ${query}`);
  if (at < 0) return '';
  let depth = 0;
  for (let i = css.indexOf('{', at); i < css.length; i++) {
    if (css[i] === '{') depth++;
    if (css[i] === '}' && --depth === 0) return css.slice(at, i + 1);
  }
  return '';
};

describe('phone edges', () => {
  it('the Market shelf stacks its rows on a phone instead of a sideways rail', () => {
    const phone = media(strip(read('views/Terminal/_components/MarketplaceShelf.vue')), '(max-width: 800px)');
    expect(phone).toMatch(/\.ms-rail\s*\{[^}]*grid-auto-flow:\s*row/);
    expect(phone).toMatch(/\.ms-rail\s*\{[^}]*overflow-x:\s*visible/);
  });

  it('a list page puts its phone shelf in the list footer, so it never cuts the last card', () => {
    for (const page of ['Tools/Tools.vue', 'Workflows/Workflows.vue', 'Skills/Skills.vue', 'Agents/Agents.vue']) {
      const source = read(`views/Terminal/CenterPanel/screens/${page}`);
      expect(source, page).toMatch(/<template #footer><MarketplaceShelf[^>]*variant="strip"/);
      expect(source, page).not.toMatch(/<MarketplaceShelf v-if="mobileView/);
    }
  });

  it('a one-column grid on a phone is minmax(0, 1fr), so a wide child cannot widen the page', () => {
    const mk = strip(read('views/One/mk/mk.css'));
    expect(media(mk, '(max-width:1100px)')).toMatch(/\.mk \.two,\.mk\.two\{grid-template-columns:minmax\(0,1fr\)\}/);
  });

  it('tab strips and sort choices wrap on a phone rather than run off the screen', () => {
    const mk = media(strip(read('views/One/mk/mk.css')), '(max-width:860px)');
    expect(mk).toMatch(/\.mk \.tabs,\.mk\.tabs\{flex-wrap:wrap!important;overflow-x:visible!important/);
    expect(mk).toMatch(/\.mk \.board-bar,\.mk\.board-bar\{flex-wrap:wrap\}/);
    expect(strip(read('mobile/MobileCollection.vue'))).toMatch(/\.m-tabs\{display:flex;flex-wrap:wrap;/);
    // A toolbar in the phone's Filter panel takes the panel's width instead of its own 600px.
    expect(strip(read('mobile/MobileCollection.vue'))).toMatch(/\.m-options-content>:not\(button\)\{flex:1 1 100%;min-width:0\}/);
    expect(strip(read('views/One/apps/appsPage.css'))).toMatch(/\.ui-focused\.is-compact \.za-page \.za-sub \{[^}]*flex-wrap: wrap;[^}]*overflow: visible;/);
    const compact = strip(read('styles/components/_compact-app.css'));
    expect(compact).toMatch(/body :is\(\.filter-chips,\.m-secondary-tabs\) \{ display: flex !important; flex-wrap: wrap;/);
    // Not in the sideways strip rule, whose nowrap !important out-ranked any override.
    const stripRule = compact.match(/body :is\(([^)]*\.m-filters \.view-tabs[^)]*)\) \{[^}]*flex-wrap: nowrap !important/);
    expect(stripRule?.[1]).toBeTruthy();
    expect(stripRule[1]).not.toMatch(/\.filter-chips|\.m-secondary-tabs/);
    expect(media(strip(read('views/Terminal/CenterPanel/screens/Goals/components/GoalsToolbar.vue')), '(max-width: 800px)')).toMatch(/\.gt-filters\s*\{\s*flex-wrap:\s*wrap/);
    expect(media(strip(read('views/Terminal/CenterPanel/screens/Chat/components/QuickActions.vue')), '(hover: none)')).toMatch(/\.suggestions-grid\s*\{[^}]*flex-wrap:\s*wrap/);
  });

  it('a long path or address breaks inside its box', () => {
    expect(strip(read('views/Terminal/CenterPanel/screens/Learning/EscalationQueue.vue'))).toMatch(/\.row-desc \{[^}]*overflow-wrap: anywhere/);
    const focused = strip(read('views/Focused/focused.css'));
    expect(focused).toMatch(/\.ui-focused\.is-compact \.focused-edit-label \{\s*flex: 0 1 auto;/);
    expect(focused).toMatch(/\.ui-focused\.is-compact \.focused-edit-row:not\(\.column\) > \.focused-edit-label \+ :not\(\.focused-switch\) \{\s*flex: 1 1 120px;\s*overflow-wrap: anywhere;/);
  });

  it("a Settings group's name has its own line on a phone", () => {
    expect(media(strip(read('views/Focused/FocusedSettings.vue')), '(max-width: 900px)')).toMatch(/\.v2-settings-group \{ flex: 0 0 100%;/);
  });

  it('the touch floor leaves an on/off switch its drawn shape', () => {
    const touch = strip(read('styles/utilities/_touch.css'));
    expect(touch.match(/button:where\(:not\(\[role='switch'\]\)\)/g)).toHaveLength(2);
    expect(touch).not.toMatch(/^\s*button,\s*$/m);
  });

  it('leaving the Apps page closes its drawer, which sits at body level', () => {
    expect(read('views/One/apps/OneApps.vue')).toMatch(/onDeactivated\(\(\) => \{\s*layer\.value = null;\s*\}\);/);
  });
});
