import { describe, it, expect, vi, beforeEach } from 'vitest';

const { onChatCompleted, onGoalCompleted } = vi.hoisted(() => ({
  onChatCompleted: vi.fn(),
  onGoalCompleted: vi.fn(),
}));
vi.mock('./ChatSkillForge.js', () => ({ default: { onChatCompleted } }));
vi.mock('../goal/SkillForgeOrchestrator.js', () => ({ default: { onGoalCompleted } }));

const { forgeFromExperience } = await import('./experienceForge.js');

beforeEach(() => {
  onChatCompleted.mockReset();
  onGoalCompleted.mockReset();
});

describe('forgeFromExperience', () => {
  it('drafts from a chat through the chat forge', async () => {
    onChatCompleted.mockResolvedValue({ status: 'draft', versionId: 'v1' });
    await expect(forgeFromExperience({ source_type: 'agent', source_id: 'exec-1' }, 'user-1'))
      .resolves.toEqual({ status: 'draft', versionId: 'v1' });
    expect(onChatCompleted).toHaveBeenCalledExactlyOnceWith('exec-1', 'user-1');
    expect(onGoalCompleted).not.toHaveBeenCalled();
  });

  it('drafts from a goal and returns only its evolution result', async () => {
    onGoalCompleted.mockResolvedValue({ analysis: {}, evolution: { status: 'draft', versionId: 'v2' } });
    await expect(forgeFromExperience({ source_type: 'goal', source_id: 'goal-1' }, 'user-1'))
      .resolves.toEqual({ status: 'draft', versionId: 'v2' });
    expect(onGoalCompleted).toHaveBeenCalledExactlyOnceWith('goal-1', 'user-1');
    expect(onChatCompleted).not.toHaveBeenCalled();
  });

  it('returns nothing when the goal forge produced nothing', async () => {
    onGoalCompleted.mockResolvedValue(null);
    await expect(forgeFromExperience({ source_type: 'goal', source_id: 'goal-2' }, 'user-1')).resolves.toBeUndefined();
  });
});
