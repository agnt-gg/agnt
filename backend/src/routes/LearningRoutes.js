import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { authenticateToken } from './Middleware.js';
import { getLearningCoordinator } from '../services/learning/LearningCoordinator.js';

const RETIRED = (_req, res) =>
  res.status(410).json({
    success: false,
    error: 'synthetic_learning_retired',
    message: 'Synthetic in-process proposal/replay loops were retired. Run offline proof-gated ratchets via scripts/rsi/.',
  });

export function createLearningRoutes(getCoordinator = getLearningCoordinator) {
  const router = express.Router();
  router.use(authenticateToken);
  const handle = fn => async (req, res) => {
    try {
      const service = await getCoordinator();
      res.json({ success: true, ...await fn(service, req) });
    } catch (error) {
      console.error('[Learning API]', error.code || 'internal_error');
      res.status(error.status || 500).json({ success: false, error: error.code || 'learning_unavailable' });
    }
  };

  router.get('/', handle((s, r) => s.summary(r.user.userId)));
  router.get('/events', handle(async (s, r) => ({
    events: await s.all(
      'SELECT id,work_id,type,capability,outcome,error_kind,trial_id,occurred_at,payload_json FROM learning_events WHERE user_id=? ORDER BY occurred_at DESC LIMIT 200',
      [r.user.userId]
    ),
  })));
  router.get('/proof-chain', handle(async () => {
    const chainPath = path.resolve(process.cwd(), 'scripts/rsi/artifacts/proof-chain.json');
    if (!fs.existsSync(chainPath)) return { chain: [] };
    try {
      const parsed = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
      return { chain: Array.isArray(parsed) ? parsed : (parsed.receipts || []) };
    } catch {
      return { chain: [] };
    }
  }));
  router.get('/opportunities', RETIRED);
  router.get('/impact', RETIRED);
  router.get('/proposals', handle(async () => ({ proposals: [] })));
  router.post('/proposals', RETIRED);
  router.post('/proposals/run', RETIRED);
  router.post('/proposals/:id/verify', RETIRED);
  router.post('/proposals/:id/promote', RETIRED);
  router.post('/proposals/:id/revert', RETIRED);
  router.post('/settings', handle((s, r) => s.setPaused(r.user.userId, r.body.paused)));
  router.post('/findings/:id/approve', handle(async (s, r) => ({ trial: await s.approve(r.user.userId, r.params.id, r.body) })));
  router.post('/findings/:id/dismiss', handle((s, r) => s.dismiss(r.user.userId, r.params.id, r.body.revision)));
  router.post('/trials/:id/keep', handle(async (s, r) => ({ policy: await s.keep(r.user.userId, r.params.id, r.body.revision, r.body.candidateHash) })));
  router.post('/trials/:id/undo', handle((s, r) => s.undo(r.user.userId, r.params.id, r.body.revision)));
  return router;
}

export default createLearningRoutes();
