import express from 'express';
import InsightModel from '../models/InsightModel.js';
import AgentMemoryModel from '../models/AgentMemoryModel.js';
import EvolutionSettingsModel from '../models/EvolutionSettingsModel.js';
import { authenticateToken } from './Middleware.js';

const InsightRoutes = express.Router();

const retired = (_req, res) =>
  res.status(410).json({
    success: false,
    error: 'legacy_evolution_retired',
    message: 'In-process evolution writes have been retired. Optimization now runs offline through proof-gated worktree ratchets.',
  });

InsightRoutes.get('/', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { targetType, targetId, status, category, autonomyDecision, limit } = req.query;
    const insights = await InsightModel.findByUserId(userId, {
      targetType, targetId, status, category, autonomyDecision,
      limit: parseInt(limit, 10) || 1000,
    });
    res.json({ success: true, insights });
  } catch (error) {
    console.error('[Insight Route] List error:', error);
    res.status(500).json({ error: 'Failed to fetch insights' });
  }
});

InsightRoutes.get('/stats', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const statusCounts = await InsightModel.getStatusCounts(userId);
    const targetCounts = await InsightModel.getTargetTypeCounts(userId);
    res.json({ success: true, statusCounts, targetCounts });
  } catch (error) {
    console.error('[Insight Route] Stats error:', error);
    res.status(500).json({ error: 'Failed to fetch insight stats' });
  }
});

InsightRoutes.get('/target/:targetType/:targetId', authenticateToken, async (req, res) => {
  try {
    const { targetType, targetId } = req.params;
    const { status } = req.query;
    const insights = await InsightModel.findByTarget(targetType, targetId, { status, userId: req.user.userId });
    res.json({ success: true, insights });
  } catch (error) {
    console.error('[Insight Route] Target insights error:', error);
    res.status(500).json({ error: 'Failed to fetch target insights' });
  }
});

InsightRoutes.get('/source/:sourceType/:sourceId', authenticateToken, async (req, res) => {
  try {
    const { sourceType, sourceId } = req.params;
    const insights = await InsightModel.findBySource(sourceType, sourceId, { userId: req.user.userId });
    res.json({ success: true, insights });
  } catch (error) {
    console.error('[Insight Route] Source insights error:', error);
    res.status(500).json({ error: 'Failed to fetch source insights' });
  }
});

InsightRoutes.get('/settings', authenticateToken, async (req, res) => {
  try {
    const settings = await EvolutionSettingsModel.get(req.user.userId);
    res.json({ success: true, settings });
  } catch (error) {
    console.error('[Insight Route] Settings error:', error);
    res.status(500).json({ error: 'Failed to fetch evolution settings' });
  }
});

// ==================== AGENT MEMORY ====================

// GET /api/insights/memory — Get all memories for the current user (across all agents)
InsightRoutes.get('/memory', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 5000, 50000));
    const sort = req.query.sort === 'relevance' ? 'relevance' : 'recent';
    const memories = await AgentMemoryModel.findByUserId(userId, { limit, sort });
    res.json({ success: true, memories, count: memories.length });
  } catch (error) {
    console.error('[Insight Route] All memories error:', error);
    res.status(500).json({ error: 'Failed to fetch all memories' });
  }
});

// GET /api/insights/memory/:agentId — Get all memories for an agent
InsightRoutes.get('/memory/:agentId', authenticateToken, async (req, res) => {
  try {
    const { agentId } = req.params;
    const { memoryType } = req.query;
    const memories = await AgentMemoryModel.findByAgentId(agentId, { memoryType, userId: req.user.userId });
    res.json({ success: true, memories });
  } catch (error) {
    console.error('[Insight Route] Memory list error:', error);
    res.status(500).json({ error: 'Failed to fetch agent memories' });
  }
});

// POST /api/insights/memory/:agentId — Add a memory to an agent
InsightRoutes.post('/memory/:agentId', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { agentId } = req.params;
    const { memoryType, content } = req.body;

    if (!content) return res.status(400).json({ error: 'Content is required' });

    const id = await AgentMemoryModel.create({
      agentId,
      userId,
      memoryType: memoryType || 'fact',
      content,
    });
    res.json({ success: true, id });
  } catch (error) {
    console.error('[Insight Route] Memory create error:', error);
    res.status(500).json({ error: 'Failed to create memory' });
  }
});

// PUT /api/insights/memory/entry/:id — Update a memory entry
InsightRoutes.put('/memory/entry/:id', authenticateToken, async (req, res) => {
  try {
    const { content, relevanceScore, memoryType } = req.body;
    const changes = await AgentMemoryModel.update(req.params.id, req.user.userId, {
      content,
      relevanceScore,
      memoryType,
    });
    res.json({ success: true, updated: changes > 0 });
  } catch (error) {
    console.error('[Insight Route] Memory update error:', error);
    res.status(500).json({ error: 'Failed to update memory' });
  }
});

// DELETE /api/insights/memory/entry/:id — Delete a memory entry
InsightRoutes.delete('/memory/entry/:id', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const changes = await AgentMemoryModel.delete(req.params.id, userId);
    res.json({ success: true, deleted: changes > 0 });
  } catch (error) {
    console.error('[Insight Route] Memory delete error:', error);
    res.status(500).json({ error: 'Failed to delete memory' });
  }
});

// DELETE /api/insights/memory/orphaned — Delete all memories whose agents no longer exist
InsightRoutes.delete('/memory/orphaned', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const AgentModel = (await import('../models/AgentModel.js')).default;
    const memories = await AgentMemoryModel.findByUserId(userId, { limit: 10000 });
    const agents = await AgentModel.findAllByUserId(userId);
    const agentIds = new Set(agents.map(a => a.id));
    const specialIds = new Set(['orchestrator', '__orchestrator__']);

    let deleted = 0;
    for (const mem of memories) {
      if (!agentIds.has(mem.agent_id) && !specialIds.has(mem.agent_id)) {
        await AgentMemoryModel.delete(mem.id, userId);
        deleted++;
      }
    }
    res.json({ success: true, deleted });
  } catch (error) {
    console.error('[Insight Route] Orphaned memory cleanup error:', error);
    res.status(500).json({ error: 'Failed to clean up orphaned memories' });
  }
});

InsightRoutes.post('/escalated/reject', authenticateToken, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
    const rejected = await InsightModel.rejectEscalated(req.user.userId, ids);
    res.json({ success: true, rejected });
  } catch (error) {
    console.error('[Insight Route] Reject escalated error:', error);
    res.status(500).json({ error: 'Failed to reject escalated insights' });
  }
});

InsightRoutes.post('/:id/reject', authenticateToken, async (req, res) => {
  try {
    await InsightModel.updateStatus(req.params.id, 'rejected', req.user.userId);
    res.json({ success: true });
  } catch (error) {
    console.error('[Insight Route] Reject error:', error);
    res.status(500).json({ error: 'Failed to reject insight' });
  }
});

InsightRoutes.delete('/:id', authenticateToken, async (req, res) => {
  try {
    await InsightModel.delete(req.params.id, req.user.userId);
    res.json({ success: true });
  } catch (error) {
    console.error('[Insight Route] Delete error:', error);
    res.status(500).json({ error: 'Failed to delete insight' });
  }
});

InsightRoutes.post('/route', authenticateToken, retired);
InsightRoutes.post('/:id/route', authenticateToken, retired);
InsightRoutes.post('/settings', authenticateToken, retired);
InsightRoutes.post('/escalated/apply', authenticateToken, retired);
InsightRoutes.post('/:id/apply', authenticateToken, retired);
InsightRoutes.post('/rollup', authenticateToken, retired);

export default InsightRoutes;
