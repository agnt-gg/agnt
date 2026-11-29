const RESUME_MESSAGE_LIMIT = 12;

export function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.filter((msg) => msg && typeof msg === 'object');
}

export function formatMessageContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return '';
        if (typeof part === 'string') return part;
        if (typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function messagesToCliPrompt(messages, { emptyFallback, headerLine }) {
  const normalized = normalizeMessages(messages);
  if (normalized.length === 0) return emptyFallback;
  const lines = [
    headerLine,
    'Follow system instructions carefully. Use repository context when relevant.',
    '',
    'Conversation:',
  ];
  for (const msg of normalized) {
    const role = typeof msg.role === 'string' ? msg.role.toUpperCase() : 'USER';
    const content = formatMessageContent(msg.content);
    if (!content) continue;
    lines.push(`${role}:`, content, '');
  }
  return lines.join('\n').trim();
}

export function limitMessagesForResume(messages, hasSession, limit = RESUME_MESSAGE_LIMIT) {
  if (!hasSession) return messages;
  if (!Array.isArray(messages)) return [];
  if (messages.length <= limit) return messages;
  return messages.slice(messages.length - limit);
}
