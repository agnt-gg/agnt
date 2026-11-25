/**
 * The text history of each conversation this server started or continued.
 *
 * AGNT's chat endpoints take the prior turns with every message, so the server
 * keeps them per conversation id. Bounded on both axes: the oldest conversation
 * is dropped past MAX_CONVERSATIONS, the oldest turns past MAX_MESSAGES.
 */

export const MAX_CONVERSATIONS = 50;
export const MAX_MESSAGES = 40;

export function createConversationStore({ maxConversations = MAX_CONVERSATIONS, maxMessages = MAX_MESSAGES } = {}) {
  const conversations = new Map();

  const touch = (id, entry) => {
    conversations.delete(id);
    conversations.set(id, entry);
    while (conversations.size > maxConversations) conversations.delete(conversations.keys().next().value);
    return entry;
  };

  return {
    has: (id) => conversations.has(id),

    /** Prior turns as `{ role, content }`, oldest first. */
    history(id) {
      const entry = conversations.get(id);
      return entry ? entry.messages.map((message) => ({ ...message })) : [];
    },

    /** Replaces a conversation's history (used when it is rebuilt from AGNT's log). */
    seed(id, messages) {
      touch(id, { messages: messages.slice(-maxMessages), pending: null });
    },

    /** Records a message whose answer has not arrived yet. */
    setPending(id, message) {
      const entry = conversations.get(id) || { messages: [], pending: null };
      entry.pending = message;
      touch(id, entry);
    },

    pending: (id) => conversations.get(id)?.pending ?? null,

    /** Appends one finished exchange. */
    commit(id, userMessage, assistantMessage) {
      const entry = conversations.get(id) || { messages: [], pending: null };
      entry.messages.push({ role: 'user', content: userMessage }, { role: 'assistant', content: assistantMessage });
      if (entry.messages.length > maxMessages) entry.messages = entry.messages.slice(-maxMessages);
      entry.pending = null;
      touch(id, entry);
    },

    get size() { return conversations.size; },
  };
}

/** The user and assistant text turns of a stored provider history. */
export function textTurns(messages) {
  if (!Array.isArray(messages)) return [];
  const turns = [];
  for (const message of messages) {
    if (message?.role !== 'user' && message?.role !== 'assistant') continue;
    const content = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n')
        : '';
    if (content.trim()) turns.push({ role: message.role, content });
  }
  return turns;
}
