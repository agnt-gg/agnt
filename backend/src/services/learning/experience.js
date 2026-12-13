import { hash, toolOutcome } from './learningContract.js';

const DAY = 86400000;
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

export async function outcomeSummary(service, userId, since) {
  const reviews = await service.get(`SELECT
      COUNT(*) FILTER (WHERE capability='team' AND outcome='succeeded') AS approvals,
      COUNT(*) FILTER (WHERE capability='team' AND outcome='failed') AS sentBack,
      COUNT(*) FILTER (WHERE capability='correction') AS correctionSignals
    FROM learning_events WHERE user_id=? AND type='review' AND occurred_at>=?`, [userId, since]);
  const exposures = await service.all(`SELECT e.capability, COUNT(DISTINCT w.id) AS runs,
      COUNT(DISTINCT CASE WHEN w.state='failed' THEN w.id END) AS failed,
      COUNT(DISTINCT r.work_id) AS corrected
    FROM learning_events e JOIN learning_work w ON w.id=e.work_id AND w.user_id=e.user_id
    LEFT JOIN learning_events r ON r.work_id=e.work_id AND r.type='review' AND r.capability='correction'
    WHERE e.user_id=? AND e.type='exposure' AND e.occurred_at>=?
    GROUP BY e.capability ORDER BY runs DESC, e.capability LIMIT 100`, [userId, since]);
  return { ...reviews, exposures };
}

// Only fresh completion events enter the queue. Reconciliation never schedules work.
// `generate` drafts a skill from one queued row; without it nothing is claimed.
export async function processExperiences(service, userId, { generate, onDraft } = {}) {
  if (typeof generate !== 'function') return;
  const now = service.clock();
  const rows = await service.all(`SELECT w.id, w.source_type, w.source_id FROM learning_events e
    JOIN learning_work w ON w.id=e.work_id AND w.user_id=e.user_id
    WHERE e.user_id=? AND e.type='experience' AND e.outcome='succeeded' AND w.state='completed'
      AND e.occurred_at BETWEEN ? AND ? AND (w.source_type='goal' OR
        (w.source_type='agent' AND (json_extract(e.payload_json,'$.attempts')>=2 OR json_extract(e.payload_json,'$.reason')='lesson')))
      AND NOT EXISTS (SELECT 1 FROM learning_events x WHERE x.work_id=w.id AND x.type IN ('review','forge'))
    ORDER BY e.occurred_at LIMIT 4`, [userId, now - DAY, now - 60000]);
  for (const row of rows) {
    const table = row.source_type === 'goal' ? 'goals' : 'agent_executions';
    const current = await service.get('SELECT status FROM ' + table + ' WHERE id=? AND user_id=?', [row.source_id, userId]);
    const claim = await service.append(userId, row.id, { eventKey: 'forge:' + row.id, type: 'forge',
      capability: row.source_type, occurredAt: service.clock() });
    if (!claim.inserted || !['completed','validated'].includes(current?.status)) continue;
    if (await service.get("SELECT 1 FROM learning_events WHERE work_id=? AND type='review'", [row.id])) continue;
    try {
      const result = await generate(row, userId);
      if (result?.status === 'draft' && result.versionId) await onDraft(result, row.id);
    } catch (error) {
      console.warn('[Learning] Could not process example:', error.code || error.message);
    }
  }
}
