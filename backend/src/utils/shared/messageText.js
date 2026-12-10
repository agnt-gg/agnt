/**
 * The text of an assistant message, whatever shape the adapter returned:
 * a string, or an array of content blocks ({type:'text'|'output_text', text}).
 * Non-text blocks (tool_use, thinking, images) contribute nothing.
 */
export function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content?.text ?? '');
  return content
    .map((part) => (typeof part === 'string' ? part : (part && (part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string' ? part.text : '')))
    .filter(Boolean)
    .join('\n');
}
