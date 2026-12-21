import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { authenticateToken } from './Middleware.js';
import { getLearningCoordinator } from '../services/learning/LearningCoordinator.js';
import { spawnRsiScript } from '../services/learning/rsiAutoScheduler.js';
import { isNonOwnerMember } from '../services/security/memberIsolation.js';
import { execFileSync } from '../services/security/toolProcess.js';

const RETIRED = (_req, res) =>
  res.status(410).json({
    success: false,
    error: 'synthetic_learning_retired',
    message: 'Synthetic in-process proposal/replay loops were retired. Run offline proof-gated ratchets via scripts/rsi/.',
  });

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,64}$/;

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readRsiOverview() {
  const root = process.cwd();
  const artifacts = path.join(root, 'scripts', 'rsi', 'artifacts');
  const chainRaw = readJsonSafe(path.join(artifacts, 'proof-chain.json'), { receipts: [] });
  const receipts = Array.isArray(chainRaw) ? chainRaw : (chainRaw.receipts || []);
  const ore = readJsonSafe(path.join(artifacts, 'ore-dossier.json'), { available: false, clusters: [] });
  const lineage = readJsonSafe(path.join(artifacts, 'lineage.json'), { elitesByLever: {}, consecutiveFailuresByLever: {}, nodes: [] });
  const canary = readJsonSafe(path.join(artifacts, 'canary-state.json'), { armed: false, status: 'idle', regressions: [] });
  const schedulerState = readJsonSafe(path.join(artifacts, 'rsi-scheduler-state.json'), { lastAutoEvolveAtMs: 0, lastCanaryCheckAtMs: 0 });
  const config = {
    paused: false,
    nightlyAutoEvolve: true,
    nightlyIntervalHours: 24,
    canaryCheckIntervalHours: 6,
    landingMode: 'supervised',
    proposerRunner: 'claude',
    adversaryRunner: 'codex',
    nightlyCron: '0 3 * * *',
    ...readJsonSafe(path.join(artifacts, 'rsi-config.json'), {}),
  };

  const graveyardPath = path.join(artifacts, 'graveyard.jsonl');
  const graveyardCount = fs.existsSync(graveyardPath)
    ? fs.readFileSync(graveyardPath, 'utf8').split(/\r?\n/).filter(Boolean).length
    : 0;

  const kernelsPath = path.join(process.env.APPDATA || '', 'AGNT', 'kernels', 'kernels.json');
  const kernelsManifest = readJsonSafe(kernelsPath, { kernels: [] });
  const kernels = (kernelsManifest.kernels || [])
    .filter(k => ['z3', 'cvc5', 'lean', 'drat-trim'].includes(k.name))
    .map(k => ({ name: k.name, version: k.version, pinned: Boolean(k.sha256) }));

  const vaultManifestPath = path.join(process.env.APPDATA || '', 'AGNT', 'rsi-vault', 'vault-manifest.json');
  const vaultManifest = readJsonSafe(vaultManifestPath, { files: {} });
  const vaultFiles = Object.keys(vaultManifest.files || {});

  let branches = [];
  try {
    const raw = execFileSync('git', ['branch', '--list', 'rsi/*', '--format=%(refname:short)|%(objectname:short)|%(subject)'], {
      cwd: root,
      encoding: 'utf8',
    });
    branches = raw.split(/\r?\n/).filter(Boolean).map(line => {
      const [name, sha, ...subj] = line.split('|');
      return {
        name,
        slug: name.replace(/^rsi\//, ''),
        sha,
        subject: subj.join('|'),
      };
    });
  } catch {
    branches = [];
  }

  return {
    config,
    receipts,
    branches,
    ore: {
      available: Boolean(ore.available),
      minedAt: ore.minedAt || null,
      memoryStats: ore.memoryStats || null,
      topClusters: (ore.clusters || []).slice(0, 8),
    },
    lineage: {
      elitesByLever: lineage.elitesByLever || {},
      consecutiveFailuresByLever: lineage.consecutiveFailuresByLever || {},
      totalNodes: (lineage.nodes || []).length,
    },
    canary,
    scheduler: {
      nightlyAutoEvolve: config.nightlyAutoEvolve !== false,
      nightlyIntervalHours: config.nightlyIntervalHours || 24,
      canaryCheckIntervalHours: config.canaryCheckIntervalHours || 6,
      lastAutoEvolveAtMs: schedulerState.lastAutoEvolveAtMs || 0,
      lastCanaryCheckAtMs: schedulerState.lastCanaryCheckAtMs || 0,
    },
    graveyardCount,
    kernels,
    vault: {
      sealed: vaultFiles.length > 0,
      fileCount: vaultFiles.length,
      updatedAt: vaultManifest.updatedAt || null,
    },
  };
}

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
  /** Restrict RSI endpoints to the instance owner. */
  const requireRsiOwner = (req, res, next) => {
    if (isNonOwnerMember(req.user?.userId)) {
      return res.status(403).json({ success: false, error: 'owner_required' });
    }
    return next();
  };

  router.get('/proof-chain', requireRsiOwner, handle(async () => {
    const overview = readRsiOverview();
    return { chain: overview.receipts };
  }));
  router.get('/rsi-overview', requireRsiOwner, handle(async () => ({ rsi: readRsiOverview() })));
  router.post('/rsi/config', requireRsiOwner, handle(async (_s, req) => {
    const configPath = path.resolve(process.cwd(), 'scripts/rsi/artifacts/rsi-config.json');
    const cur = readJsonSafe(configPath, {
      schemaVersion: 1,
      paused: false,
      nightlyAutoEvolve: true,
      nightlyIntervalHours: 24,
      canaryCheckIntervalHours: 6,
      landingMode: 'supervised',
      proposerRunner: 'claude',
      adversaryRunner: 'codex',
    });
    const body = req.body || {};
    if (typeof body.paused === 'boolean') cur.paused = body.paused;
    if (typeof body.nightlyAutoEvolve === 'boolean') cur.nightlyAutoEvolve = body.nightlyAutoEvolve;
    if (body.landingMode === 'supervised' || body.landingMode === 'auto_canary') cur.landingMode = body.landingMode;
    if (body.proposerRunner === 'claude' || body.proposerRunner === 'codex') {
      cur.proposerRunner = body.proposerRunner;
      cur.adversaryRunner = body.proposerRunner === 'claude' ? 'codex' : 'claude';
    }
    cur.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(cur, null, 2) + '\n', 'utf8');
    return { config: cur };
  }));
  router.post('/rsi/run', requireRsiOwner, handle(async (_s, req) => {
    const scriptPath = path.resolve(process.cwd(), 'scripts/rsi/evolve.mjs');
    if (!fs.existsSync(scriptPath)) {
      const err = new Error('rsi_evolve_script_missing');
      err.status = 404;
      err.code = 'rsi_evolve_script_missing';
      throw err;
    }
    const args = ['--single'];
    if (req.body?.liveArena) args.push('--live-arena');
    return { started: true, pid: spawnRsiScript(scriptPath, args).pid };
  }));
  router.post('/rsi/branches/:slug/merge', requireRsiOwner, handle(async (_s, req) => {
    const slug = String(req.params.slug || '');
    if (!SAFE_SLUG_RE.test(slug)) {
      const err = new Error('invalid_branch_slug');
      err.status = 400;
      err.code = 'invalid_branch_slug';
      throw err;
    }
    const branch = `rsi/${slug}`;
    execFileSync('git', ['merge', '--ff-only', branch], { cwd: process.cwd(), encoding: 'utf8' });
    return { merged: true, branch };
  }));
  router.post('/rsi/branches/:slug/reject', requireRsiOwner, handle(async (_s, req) => {
    const slug = String(req.params.slug || '');
    if (!SAFE_SLUG_RE.test(slug)) {
      const err = new Error('invalid_branch_slug');
      err.status = 400;
      err.code = 'invalid_branch_slug';
      throw err;
    }
    const branch = `rsi/${slug}`;
    try { execFileSync('git', ['branch', '-D', branch], { cwd: process.cwd(), encoding: 'utf8' }); } catch { /* ignore */ }
    return { rejected: true, branch };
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
