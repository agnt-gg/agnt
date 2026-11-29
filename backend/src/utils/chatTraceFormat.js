/**
 * Build a summarized trace string from an agent chat execution, its tool
 * executions, and its conversation log.
 */
export function buildChatTrace(execution, toolExecutions, conversationLog) {
  const maxChars = 1500;
  let trace = `=== AGENT CHAT EXECUTION ===
Agent: ${execution.agentName || execution.agentId || 'Unknown'}
Status: ${execution.status}
Tool Calls: ${execution.toolCallsCount || 0}
Duration: ${execution.endTime && execution.startTime ? Math.round((new Date(execution.endTime) - new Date(execution.startTime)) / 1000) + 's' : 'unknown'}

`;

  trace += `=== CURRENT USER REQUEST ===\n${String(execution.initialPrompt || '').slice(0, 12000)}\n\n`;

  if (conversationLog?.full_history) {
    try {
      const messages = JSON.parse(conversationLog.full_history);
      const userMessages = messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content.substring(0, 200) : '');
      trace += `=== USER MESSAGES ===\n${userMessages.join('\n---\n').substring(0, maxChars)}\n\n`;
    } catch { /* ignore */ }
  }

  if (toolExecutions.length > 0) {
    trace += `=== TOOL EXECUTIONS ===\n`;
    for (const te of toolExecutions.slice(-15)) {
      const input = te.input ? String(typeof te.input === 'string' ? te.input : JSON.stringify(te.input)).substring(0, 200) : '';
      const output = te.output ? String(typeof te.output === 'string' ? te.output : JSON.stringify(te.output)).substring(0, 200) : '';
      trace += `Tool: ${te.toolName || te.tool_name} [${te.status}] ID: ${te.toolCallId || te.tool_call_id || te.id}\n  Input: ${input}\n  Output: ${output}\n\n`;
    }
  }

  if (execution.finalResponse) {
    trace += `=== FINAL RESPONSE ===\n${execution.finalResponse.substring(0, maxChars)}\n`;
  }

  return trace;
}
