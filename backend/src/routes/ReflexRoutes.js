import express from 'express';
import { authenticateToken } from './Middleware.js';
import { getReflexService } from '../services/localModels/reflex/ReflexService.js';

/**
 * Creates Express routes for inspecting and controlling the local reflex memory.
 */
export function createReflexRoutes(getService = getReflexService) {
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
      res.status(500).json({ error: error.message || 'Failed to save reflex config' });
    }
  });

  router.get('/skills', authenticateToken, (req, res) => {
    try {
      res.json({ ok: true, skills: getService().listSkills(req.user.id) });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Failed to list skills' });
    }
  });

  router.post('/skills/forget', authenticateToken, (req, res) => {
    try {
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
      if (!prompt.trim()) return res.status(400).json({ error: 'prompt is required' });
      res.json({ ok: true, forgotten: getService().forgetChatSkill(req.user.id, prompt) });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Failed to forget skill' });
    }
  });

  router.delete('/skills/:id', authenticateToken, (req, res) => {
    try {
      const forgotten = getService().forgetSkillById(req.user.id, req.params.id);
      if (!forgotten) return res.status(404).json({ error: 'Skill not found' });
      res.json({ ok: true, forgotten });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Failed to forget skill' });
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
      const description = String(req.body?.description || '');
      res.json(await getService().saveCartridge(req.user.id, name, description));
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

  return router;
}

export default createReflexRoutes();
