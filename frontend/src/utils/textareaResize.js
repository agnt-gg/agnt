// Track all event listeners for cleanup
export const eventListeners = new Map();

export function resizeTextarea(textarea) {
  const oldFocusListener = eventListeners.get(`${textarea.id || textarea}_focus`);
  const oldBlurListener = eventListeners.get(`${textarea.id || textarea}_blur`);

  if (oldFocusListener) {
    textarea.removeEventListener('focus', oldFocusListener);
  }
  if (oldBlurListener) {
    textarea.removeEventListener('blur', oldBlurListener);
  }

  textarea.addEventListener('focus', onTextareaFocus);
  textarea.addEventListener('blur', onTextareaBlur);

  eventListeners.set(`${textarea.id || textarea}_focus`, onTextareaFocus);
  eventListeners.set(`${textarea.id || textarea}_blur`, onTextareaBlur);

  const fieldGroup = textarea.closest('.field-group');
  if (fieldGroup) {
    const oldClickListener = eventListeners.get(`${fieldGroup.id || fieldGroup}_click`);
    if (oldClickListener) {
      fieldGroup.removeEventListener('click', oldClickListener);
    }
    fieldGroup.addEventListener('click', preventFocus);
    eventListeners.set(`${fieldGroup.id || fieldGroup}_click`, preventFocus);
  }
}

function onTextareaFocus(event) {
  const textarea = event.target;
  textarea.style.height = 'auto';
  textarea.style.height = textarea.scrollHeight - 12 + 'px';
}

function onTextareaBlur(event) {
  const textarea = event.target;
  textarea.style.height = 'auto';
}

function preventFocus(event) {
  if (event.target.tagName !== 'TEXTAREA') {
    event.preventDefault();
    const textarea = event.currentTarget.querySelector('textarea');
    if (textarea) {
      textarea.blur();
    }
  }
}
