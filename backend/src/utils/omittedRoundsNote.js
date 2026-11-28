/**
 * The note context management adds to a turn's request when earlier tool
 * rounds of that turn were left out of what is sent. It carries no count, so
 * the request reads the same at every later cut.
 */
export const OMITTED_ROUNDS_NOTE = '[Earlier tool rounds from this request were left out to fit the context window. Their results are no longer visible; run a tool again if you need its output.]';

const SEPARATOR = '\n\n';

/** The message with the note appended once. */
export function withOmittedRoundsNote(message) {
  if (typeof message.content === 'string') {
    return message.content.endsWith(OMITTED_ROUNDS_NOTE) ? message : { ...message, content: `${message.content}${SEPARATOR}${OMITTED_ROUNDS_NOTE}` };
  }
  if (Array.isArray(message.content)) {
    return message.content.some((block) => block?.text === OMITTED_ROUNDS_NOTE)
      ? message
      : { ...message, content: [...message.content, { type: 'text', text: OMITTED_ROUNDS_NOTE }] };
  }
  if (Array.isArray(message.parts)) {
    return message.parts.some((part) => part?.text === OMITTED_ROUNDS_NOTE)
      ? message
      : { ...message, parts: [...message.parts, { text: OMITTED_ROUNDS_NOTE }] };
  }
  return message;
}

/** Text without the note, for comparing a request across cuts. */
export function stripOmittedRoundsNote(text) {
  return String(text).split(`${SEPARATOR}${OMITTED_ROUNDS_NOTE}`).join('').split(OMITTED_ROUNDS_NOTE).join('');
}
