/**
 * Server-sent events, read from a fetch Response body.
 *
 * AGNT streams every chat turn as SSE (`event: <name>` + `data: <json>`).
 * Chunks arrive at arbitrary byte boundaries, so a frame is only complete
 * at its blank line; this parser buffers until then.
 */

/** Incremental parser: push() text as it arrives, end() flushes a final frame. */
export function createSseParser(onEvent) {
  let buffer = '';
  let eventName = 'message';
  let dataLines = [];

  const dispatch = () => {
    if (dataLines.length === 0) {
      eventName = 'message';
      return;
    }
    const raw = dataLines.join('\n');
    let data = raw;
    try { data = JSON.parse(raw); } catch { /* plain-text data stays a string */ }
    onEvent({ event: eventName, data });
    eventName = 'message';
    dataLines = [];
  };

  const handleLine = (line) => {
    if (line === '') return dispatch();
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value || 'message';
    else if (field === 'data') dataLines.push(value);
    return undefined;
  };

  return {
    push(text) {
      buffer += text;
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        handleLine(line);
      }
    },
    end() {
      if (buffer) handleLine(buffer.replace(/\r$/, ''));
      buffer = '';
      dispatch();
    },
  };
}

/** Async-iterates the events of a streamed Response body. */
export async function* readSseEvents(body) {
  const queue = [];
  const parser = createSseParser((event) => queue.push(event));
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    parser.push(decoder.decode(chunk, { stream: true }));
    while (queue.length) yield queue.shift();
  }
  parser.push(decoder.decode());
  parser.end();
  while (queue.length) yield queue.shift();
}
