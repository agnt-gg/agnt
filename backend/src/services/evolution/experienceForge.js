/**
 * Drafts a skill from one completed chat or goal taken off the learning queue.
 * The host registers this with the learning engine at startup, because
 * learning sits below evolution and goals and cannot import them itself.
 */
export async function forgeFromExperience(row, userId) {
  if (row.source_type === 'agent') {
    const { default: chat } = await import('./ChatSkillForge.js');
    return chat.onChatCompleted(row.source_id, userId);
  }
  const { default: goals } = await import('../goal/SkillForgeOrchestrator.js');
  return (await goals.onGoalCompleted(row.source_id, userId))?.evolution;
}
