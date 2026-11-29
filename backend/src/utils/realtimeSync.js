/**
 * Real-time Sync Utility
 * Broadcasts database changes to all connected clients via Socket.IO
 */
import { getPort } from './runtimePorts.js';
const credentialUserId = (userId) => { const fn = getPort('auth.credentialUserId'); return fn ? fn(userId) : userId; };

// High-frequency streaming events fire per-token during chat responses.
// Logging each one floods the console with hundreds of lines per message
// and drowns out everything else. Start/end events still log so you can
// see when a stream begins/ends — just not every chunk in between.
const SILENT_BROADCAST_EVENTS = new Set([
  'chat:content_delta',
  'chat:autonomous_content_delta',
]);

/**
 * Broadcast an event to all connected clients
 * @param {string} event - Event name (e.g., 'agent:created', 'workflow:updated')
 * @param {object} data - Data to broadcast
 */
export function broadcast(event, data) {
  if (global.io) {
    global.io.emit(event, data);
    if (!SILENT_BROADCAST_EVENTS.has(event)) {
      console.log(`[Realtime] Broadcasted ${event} to all clients`);
    }
  }
}

/**
 * Broadcast an event to a specific user's clients
 * @param {string} userId - User ID to target
 * @param {string} event - Event name
 * @param {object} data - Data to broadcast
 */
export function broadcastToUser(userId, event, data) {
  if (global.io) {
    const room = `user:${userId}`;
    // A team workspace's events (its workflows' status, outputs, errors) also reach the
    // instance owner it acts for: nobody's socket ever joins the workspace's own room.
    const actingFor = credentialUserId(userId);
    const rooms = actingFor && actingFor !== userId ? [room, `user:${actingFor}`] : [room];
    if (!SILENT_BROADCAST_EVENTS.has(event)) {
      const numClients = rooms.reduce((sum, name) => sum + (global.io.sockets.adapter.rooms.get(name)?.size || 0), 0);
      console.log(`[Realtime] Broadcasting ${event} to room ${rooms.join(' + ')} (${numClients} clients)`);
    }
    global.io.to(rooms.length === 1 ? room : rooms).emit(event, data);
  } else {
    console.log(`[Realtime] Cannot broadcast - Socket.IO not initialized`);
  }
}

/**
 * Standard event names for consistency
 */
export const RealtimeEvents = {
  // Agents
  AGENT_CREATED: 'agent:created',
  AGENT_UPDATED: 'agent:updated',
  AGENT_DELETED: 'agent:deleted',

  // Workflows
  WORKFLOW_CREATED: 'workflow:created',
  WORKFLOW_UPDATED: 'workflow:updated',
  WORKFLOW_DELETED: 'workflow:deleted',
  WORKFLOW_STATUS_CHANGED: 'workflow:status_changed',

  // Executions
  EXECUTION_STARTED: 'execution:started',
  EXECUTION_COMPLETED: 'execution:completed',
  EXECUTION_FAILED: 'execution:failed',

  // Goals
  GOAL_CREATED: 'goal:created',
  GOAL_UPDATED: 'goal:updated',
  GOAL_DELETED: 'goal:deleted',

  // Content Outputs
  CONTENT_CREATED: 'content:created',
  CONTENT_UPDATED: 'content:updated',
  CONTENT_DELETED: 'content:deleted',

  // Groups
  GROUP_CREATED: 'group:created',
  GROUP_UPDATED: 'group:updated',
  GROUP_DELETED: 'group:deleted',

  // Tools
  TOOL_CREATED: 'tool:created',
  TOOL_UPDATED: 'tool:updated',
  TOOL_DELETED: 'tool:deleted',

  // Widget definitions. The frontend caches widget `source_code` for the life
  // of the page; without these events a widget edited from chat, another tab
  // or a plugin install renders stale until a full reload. Emit via
  // utils/widgetChangeNotifier.js — never call broadcast directly.
  WIDGET_CREATED: 'widget:created',
  WIDGET_UPDATED: 'widget:updated',
  WIDGET_DELETED: 'widget:deleted',

  // Security (PRD-051 NOPE guardrail)
  SECURITY_BLOCKED: 'security:blocked', // Phase 2+ (strict mode)
  SECURITY_WARNED: 'security:warned', // audit-mode "would block" events

  // Chat Messages (real-time sync across tabs)
  CHAT_MESSAGE_START: 'chat:message_start',
  CHAT_CONTENT_DELTA: 'chat:content_delta',
  CHAT_TOOL_START: 'chat:tool_start',
  CHAT_TOOL_END: 'chat:tool_end',
  CHAT_MESSAGE_END: 'chat:message_end',
  CHAT_USER_MESSAGE: 'chat:user_message',

  // Chat RUN LIFECYCLE — not chat CONTENT.
  //
  // The chat:* events above mirror a turn's content as it streams, which only
  // helps a client that was already watching when the turn began: they carry no
  // replay, so a client that arrives mid-run has missed chat:message_start and
  // every delta before it connected.
  //
  // This announces that a run EXISTS. A client hearing it reattaches over the
  // SSE replay path (GET /orchestrator/runs/:id/stream), which hands back the
  // whole turn from conversation_started onward. One tiny event per turn buys
  // what the delta fire-hose structurally cannot: a client that opened late,
  // or was looking at another conversation, still picks the run up in full and
  // without a reload.
  //
  // Carries `originClientId` so the client that STARTED the run can recognise
  // and ignore its own announcement — see the header of
  // frontend/src/services/clientId.js for why timing cannot be relied on here.
  RUN_STARTED: 'run:started',

  // Autonomous AI Messages (AI-initiated without user trigger)
  AUTONOMOUS_MESSAGE_START: 'chat:autonomous_message_start',
  AUTONOMOUS_CONTENT_DELTA: 'chat:autonomous_content_delta',
  AUTONOMOUS_MESSAGE_END: 'chat:autonomous_message_end',

  // AI-driven in-app tutorials — broadcast so any tab (not just the
  // SSE-originating one) renders the highlight/tour overlay.
  TUTORIAL_START: 'tutorial:start',
  TUTORIAL_END: 'tutorial:end',

  // Async Tool Execution
  ASYNC_TOOL_QUEUED: 'chat:async_tool_queued',
  ASYNC_TOOL_STARTED: 'chat:async_tool_started',
  ASYNC_TOOL_PROGRESS: 'chat:async_tool_progress',
  ASYNC_TOOL_COMPLETED: 'chat:async_tool_completed',
  ASYNC_TOOL_FAILED: 'chat:async_tool_failed',

  // Goal Task Progress
  GOAL_TASK_UPDATED: 'goal:task_updated',

  // AGI Loop (Goal Iterations)
  GOAL_ITERATION_START: 'goal:iteration_start',
  GOAL_ITERATION_EVALUATE: 'goal:iteration_evaluate',
  GOAL_ITERATION_REPLAN: 'goal:iteration_replan',
  GOAL_ITERATION_END: 'goal:iteration_end',
  GOAL_LOOP_COMPLETED: 'goal:loop_completed',
  GOAL_LOOP_ERROR: 'goal:loop_error',

  // SkillForge
  SKILLFORGE_EVOLUTION_COMPLETE: 'skillforge:evolution_complete',

  // Experiments
  EXPERIMENT_STATUS: 'experiment:status',
  EXPERIMENT_RUN_COMPLETED: 'experiment:run_completed',
  EXPERIMENT_RESULT: 'experiment:result',
  EXPERIMENT_ITERATION: 'experiment:iteration',

  // Plugins
  PLUGIN_INSTALLED: 'plugin:installed',
  PLUGIN_UNINSTALLED: 'plugin:uninstalled',

  // Auth Providers (cloud-backed; broadcast after the local backend mutates them
  // so connected clients can refresh their provider list without a page reload).
  PROVIDER_CREATED: 'provider:created',
  PROVIDER_UPDATED: 'provider:updated',
  PROVIDER_DELETED: 'provider:deleted',
};

export default {
  broadcast,
  broadcastToUser,
  RealtimeEvents,
};
