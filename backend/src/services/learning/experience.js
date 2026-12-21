import { hash, toolOutcome } from './learningContract.js';

function unpack(value) {
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value;
}

export async function recordExperience(service, userId, workId, sourceType, sourceId, state, rows, context) {
  if (!['completed', 'failed'].includes(state)) return;
  const occurredAt = service.clock();
  const append = event => service.append(userId, workId, { occurredAt, ...event });
  const exposures = new Set();
  function expose(kind, id) {
    if (typeof id === 'string' && id && id.length <= 100 && /^[\w.:-]+$/.test(id)) exposures.add(kind + ':' + id);
  }
  for (const id of context.exposure?.proposalIds || []) expose('prompt', id);
  for (const id of [...(context.exposure?.memoryIds || []), ...(context.taskMemoryIds || [])]) expose('memory', id);
  let corrected = false;
  let hasLesson = false;
  for (const row of rows) {
    if (row.status !== 'completed' || row.error) continue;
    if (!['save_agent_memory', 'activate_skill', 'record_memory_use'].includes(row.tool_name)) continue;
    const output = unpack(row.output);
    if (output?.success !== true) continue;
    if (row.tool_name === 'activate_skill' && output.skill_id && output.content_hash) {
      expose('skill', hash([output.skill_id, output.content_hash]));
    }
    if (row.tool_name === 'save_agent_memory' && output.id && unpack(row.input)?.memory_type === 'correction') corrected = true;
    if (row.tool_name === 'record_memory_use') {
      hasLesson = true;
      expose('used', unpack(row.input)?.memory_id);
    }
  }
  for (const capability of exposures) {
    await append({ eventKey: 'exposure:' + hash([workId, capability]), type: 'exposure', capability });
  }
  if (corrected) {
    const prior = await service.get(`SELECT w.id FROM agent_executions cur
      JOIN agent_executions prev ON prev.user_id=cur.user_id AND prev.conversation_id=cur.conversation_id
      JOIN learning_work w ON w.user_id=prev.user_id AND w.source_type='agent' AND w.source_id=prev.id
      WHERE cur.id=? AND cur.user_id=? AND cur.conversation_id<>'' AND prev.end_time<=cur.start_time
        AND prev.start_time<cur.start_time AND prev.agent_id IS cur.agent_id AND prev.status='completed'
      ORDER BY prev.end_time DESC LIMIT 1`, [sourceId, userId]);
    if (prior) await service.append(userId, prior.id, {
      eventKey: 'correction:' + workId, type: 'review', outcome: 'unknown', occurredAt, capability: 'correction',
    });
  }
  const clean = state === 'completed' && !corrected && rows.every(row =>
    row.status === 'completed' && !row.error && toolOutcome(row.output, null, row.status).outcome === 'succeeded');
  await append({ eventKey: 'experience:' + workId, type: 'experience', capability: sourceType,
    outcome: clean ? 'succeeded' : state === 'failed' ? 'failed' : 'unknown',
    payload: { attempts: rows.length, reason: hasLesson ? 'lesson' : 'procedure' } });
}

export async function recordReview(service, userId, taskId, revision, approve) {
  const work = await service.work(userId, 'task', taskId);
  return service.append(userId, work.id, { eventKey: 'review:' + work.id + ':' + revision,
    type: 'review', capability: 'team', outcome: approve ? 'succeeded' : 'failed',
    occurredAt: service.clock(), payload: { sourceRevision: revision } });
}
