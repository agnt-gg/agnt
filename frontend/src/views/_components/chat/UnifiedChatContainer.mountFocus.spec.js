/**
 * The chat is ready to type when it mounts, without moving the page around it.
 *
 * Regression: on a phone, AGNT One's forges put the item's editor first and
 * Annie's chat under it in one scrolling column. The mount-time focus scrolled
 * that column to the chat, so a tool opened with its form out of sight.
 */
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ChatInputBar from './ChatInputBar.vue';

const here = dirname(fileURLToPath(import.meta.url));
const container = readFileSync(join(here, 'UnifiedChatContainer.vue'), 'utf8');

describe('mount-time focus', () => {
  it('focuses the input on mount with preventScroll', () => {
    const mounted = container.slice(container.indexOf('onMounted(() => {'), container.indexOf('restoreScroll();', container.indexOf('onMounted(() => {')));
    expect(mounted).toMatch(/focusInput\(MOUNT_FOCUS\);/);
    expect(container).toMatch(/const MOUNT_FOCUS = Object\.freeze\(\{ preventScroll: true \}\);/);
  });

  it('ChatInputBar passes focus options to its textarea', async () => {
    const wrapper = mount(ChatInputBar, { props: { modelValue: '' }, attachTo: document.body, global: { directives: { tooltip: {} }, stubs: { Tooltip: { template: '<span><slot /></span>' } } } });
    const textarea = wrapper.find('textarea').element;
    let received;
    textarea.focus = (options) => { received = options; };
    wrapper.vm.focus({ preventScroll: true });
    await wrapper.vm.$nextTick();
    expect(received).toEqual({ preventScroll: true });
    wrapper.unmount();
  });
});
