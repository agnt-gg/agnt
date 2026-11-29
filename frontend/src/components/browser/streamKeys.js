// What a key press on the stream canvas means for the remote page.

/** CDP packs modifiers as a bitfield: alt=1, ctrl=2, meta=4, shift=8. */
export function modifierBits(event) {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

/**
 * Paste shortcuts: Ctrl+V / Cmd+V (with or without Shift) and Shift+Insert.
 *
 * These must not be forwarded as keystrokes. The remote browser would paste
 * from ITS clipboard, which is not the user's and is normally empty. Left to
 * the local browser instead, they raise a `paste` event carrying the user's
 * clipboard. Alt is excluded because AltGr reports as Ctrl+Alt and types
 * characters on some layouts.
 */
export function isPasteChord(event) {
  const key = String(event.key || '');
  if ((event.ctrlKey || event.metaKey) && !event.altKey && key.toLowerCase() === 'v') return true;
  return event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && key === 'Insert';
}

/** The plain text a `paste` event carries, or '' when it carries none. */
export function pastedText(event) {
  return event?.clipboardData?.getData('text/plain') || '';
}

/** Input.dispatchKeyEvent parameters for a key event forwarded as-is. */
export function keyEventParams(event) {
  const isDown = event.type === 'keydown';

  // A printable character needs `text`, or the page receives the keystroke but
  // no character is typed — the single most common mistake in a CDP input
  // bridge, and it looks like a broken keyboard rather than a missing field.
  const printable = isDown && event.key.length === 1 && !event.ctrlKey && !event.metaKey;

  return {
    type: isDown ? (printable ? 'keyDown' : 'rawKeyDown') : 'keyUp',
    key: event.key,
    code: event.code,
    windowsVirtualKeyCode: event.keyCode,
    nativeVirtualKeyCode: event.keyCode,
    modifiers: modifierBits(event),
    ...(printable ? { text: event.key, unmodifiedText: event.key } : {}),
  };
}
