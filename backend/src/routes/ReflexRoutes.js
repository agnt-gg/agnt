import express from 'express';
import { authenticateToken } from './Middleware.js';
import { getReflexService } from '../services/localModels/reflex/ReflexService.js';
import db from '../models/database/index.js';

/**
 * Creates Express routes for inspecting and controlling the local reflex pre-model.
 */
export function createReflexRoutes(getService = getReflexService, queryAll = (sql, params) => db.all(sql, params)) {
  const router = express.Router();

  router.get('/status', authenticateToken, async (req, res) => {
    try {
      res.json(await getService().getStatus(req.user.id));
    } catch (error) {
      res.status(500).json({ error: error.message || 'Failed to read reflex status' });
    }
  });

  router.post('/config', authenticateToken, (req, res) => {
    try {
      res.json({ ok: true, config: getService().updateConfig(req.body || {}) });
    } catch (error) {
      res.status(400).json({ error: error.message || 'Invalid reflex config' });
    }
  });

  router.post('/bench', authenticateToken, async (_req, res) => {
    try {
      res.json(await getService().bench());
    } catch (error) {
      res.status(500).json({ error: error.message || 'Reflex benchmark failed' });
    }
  });

  router.post('/canary', authenticateToken, async (req, res) => {
    try {
      res.json(await getService().canaryCheck({ allowRollback: req.body?.allowRollback !== false }));
    } catch (error) {
      res.status(500).json({ error: error.message || 'Canary check failed' });
    }
  });

  router.post('/bootstrap', authenticateToken, async (req, res) => {
    try {
      const result = await getService().bootstrapFromHistory(req.user.id, queryAll, {
        limit: req.body?.limit,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(500).json({ error: error.message || 'History bootstrap failed' });
    }
  });

  router.get('/cartridges', authenticateToken, (req, res) => {
    try {
      res.json({ ok: true, cartridges: getService().listCartridges(req.user.id) });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Failed to list cartridges' });
    }
  });

  router.post('/cartridges/save', authenticateToken, async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim() || 'snapshot';
      const desc = String(req.body?.description || '');
      res.json(await getService().saveCartridge(req.user.id, name, desc));
    } catch (error) {
      res.status(500).json({ error: error.message || 'Failed to save cartridge' });
    }
  });

  router.post('/cartridges/load', authenticateToken, async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Cartridge name is required' });
      res.json(await getService().loadCartridge(req.user.id, name));
    } catch (error) {
      res.status(404).json({ error: error.message || 'Failed to load cartridge' });
    }
  });

  router.get('/engram/search', authenticateToken, (req, res) => {
    try {
      const q = String(req.query.q || '');
      res.json({ ok: true, query: q, ...getService().getEngram(req.user.id).lookup(q) });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Engram search failed' });
    }
  });

  router.post('/engram/index', authenticateToken, (req, res) => {
    try {
      const dir = String(req.body?.path || '').trim();
      if (!dir) return res.status(400).json({ error: 'path is required' });
      const result = getService().getEngram(req.user.id).indexDirectory(dir, {
        maxFiles: Math.min(300, Number(req.body?.maxFiles || 150)),
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Engram index failed' });
    }
  });

  return router;
}

export default createReflexRoutes();
