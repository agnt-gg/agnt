import { matches } from '@/utils/canvas/jumpIndex.js';

export function timeOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const t = value instanceof Date ? value.getTime() : new Date(String(value || '').replace(/^(\d{4}-\d\d-\d\d) /, '$1T') || 0).getTime();
  return Number.isFinite(t) ? t : 0;
}

const DAY_NAMES = { 0: 'Sunday', 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday', 7: 'Sunday',
  SUN: 'Sunday', MON: 'Monday', TUE: 'Tuesday', WED: 'Wednesday', THU: 'Thursday', FRI: 'Friday', SAT: 'Saturday' };

/**
 * A cron expression in words, for the common shapes the demo offered
 * (hourly, daily, weekdays, weekly, monthly). Anything else is shown as-is
 * rather than mistranslated.
 */
export function cronLabel(cron) {
  const c = String(cron || '').trim();
  const parts = c.split(/\s+/);
  if (parts.length !== 5) return c || 'Custom schedule';
  const [min, hour, dom, mon, dow] = parts;
  const num = (v) => /^\d+$/.test(v);
  if (num(min) && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return +min === 0 ? 'Every hour' : `Every hour at :${min.padStart(2, '0')}`;
  }
  if (!num(min) || !num(hour) || mon !== '*') return c;
  // The approved mockup's wording: "Every Monday 9:00", "Weekdays 8:00".
  const time = `${+hour}:${min.padStart(2, '0')}`;
  if (dom === '*' && dow === '*') return `Every day ${time}`;
  if (dom === '*' && /^(MON-FRI|1-5)$/i.test(dow)) return `Weekdays ${time}`;
  if (dom === '*' && DAY_NAMES[dow.toUpperCase()]) return `Every ${DAY_NAMES[dow.toUpperCase()]} ${time}`;
  if (dow === '*' && num(dom)) return `Monthly on day ${+dom}, ${time}`;
  return c;
}

/**
 * Scheduled rows, enabled first, soonest first; each opens where it is managed.
 *
 * A schedule row has no name of its own (id, target_type, target_id, cron,
 * next_run, enabled …), so it is named after the goal it runs — `goals` is
 * goals/allGoals, titled the way the Jump catalog titles goals.
 */
export function scheduleRows(schedules, query = '', goals = []) {
  const goalById = new Map((Array.isArray(goals) ? goals : []).filter((g) => g && g.id != null).map((g) => [String(g.id), g]));
  return (Array.isArray(schedules) ? schedules : [])
    .filter((s) => s && s.id != null)
    .map((s) => {
      const isGoal = s.target_type === 'goal' && s.target_id != null;
      const goal = isGoal ? goalById.get(String(s.target_id)) : null;
      return {
        id: s.id,
        goalId: isGoal ? s.target_id : null,
        label: String(goal?.title || goal?.text || s.name || '').trim() || 'Scheduled task',
        description: String(goal?.description || goal?.text || goal?.title || '').trim(),
        cron: String(s.cron || s.cron_expression || ''),
        timezone: s.timezone || '',
        cadence: cronLabel(s.cron || s.cron_expression),
        next: s.enabled ? timeOf(s.next_run) : 0,
        last: timeOf(s.last_run),
        lastStatus: s.last_status || '',
        lastError: s.last_error || '',
        runCount: Number(s.run_count) || 0,
        enabled: !!s.enabled,
        // The routine card: how each run works (a schedule made before this was recorded asks first),
        // and the chat it was made in, if any.
        runMode: s.run_mode === 'auto' ? 'auto' : 'ask',
        sourceConversationId: s.source_conversation_id || null,
      };
    })
    .filter((r) => matches(query, r.label, r.cadence))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.next || Infinity) - (b.next || Infinity) || a.label.localeCompare(b.label));
}

