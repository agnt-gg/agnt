import express from 'express';
import InsightModel from '../models/InsightModel.js';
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
