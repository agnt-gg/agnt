import { dbReady } from '../models/database/index.js';
import { broadcast, broadcastToUser, RealtimeEvents } from '../utils/realtimeSync.js';
import WorkflowProcessBridge from '../workflow/WorkflowProcessBridge.js';
import WorkflowModel from '../models/WorkflowModel.js';
import CodexCliSessionManager from '../services/ai/CodexCliSessionManager.js';
import { startLicenceEnforcer } from '../services/auth/licenceEnforcer.js';

export function createServerBootServices({ markBoot, installAndRegisterPlugins, loadOrchestratorTools, logBootSummary, announceBootFinished, RestartManager }) {
  async function bootStep(label, task) {
    try {
      await task();
    } catch (error) {
      console.warn(`[Server] ${label} failed (non-fatal):`, error?.message || error);
    }
  }
  
  /**
   * Everything after listen. Ordering is by DEPENDENCY, not habit: the steps
   * that depend on nothing run concurrently, and the workflow process — which
   * is what re-arms timer workflows — starts as soon as the plugin steps it
   * must not race have finished, instead of after every other step.
   */
  const benchMode = process.env.AGNT_BENCH_MODE === '1';

  async function deferredInit() {
    // Independent and fail-soft; none of them gates anything below.
    const independentSteps = Promise.all([
      // Re-encrypt credentials written under the published key with this
      // install's own key. A no-op unless a legacy key is available AND legacy
      // rows exist. Dual-key decrypt (utils/encryption.js) means every row is
      // readable whether or not this ever runs.
      bootStep('credential re-encryption', async () => {
        const { default: db } = await import('../models/database/index.js');
        const { migrateEncryptedColumns } = await import('../utils/encryptionMigration.js');
        const result = await migrateEncryptedColumns(db);
        if (result.migrated > 0 || result.skipped > 0 || result.unreadable > 0) {
          console.log(
            `[encryption] migrated=${result.migrated} skipped=${result.skipped} ` +
              `unreadable=${result.unreadable} sidecar=${result.sidecar || 'none'}`
          );
        }
      }),
      // Warm Codex thread cache so conversations can resume after restarts.
      ...(benchMode ? [] : [bootStep('Codex thread cache', () => CodexCliSessionManager.init())]),
      // Builtin skills to ~/.agnt/skills/, THEN discovery, which scans them.
      bootStep('skills', async () => {
        const { bootstrapBuiltinSkills } = await import('../utils/builtinSkillBootstrap.js');
        await bootstrapBuiltinSkills();
        const { default: SkillDiscoveryService } = await import('../services/SkillDiscoveryService.js');
        await SkillDiscoveryService.init();
        console.log('Skill discovery initialized');
      }),
      // The MCP tool service loads its schema cache from disk at import; `build()`
      // then serves it without spawning servers. Touch it here so that read
      // happens during boot rather than on the first chat call.
      bootStep('MCP schema cache', async () => {
        await import('../services/MCPToolService.js');
        console.log('[Server] MCP schema cache loaded from disk');
      }),
    ]).then(() => markBoot('services-ready'));
  
    if (!benchMode) {
      wireWorkflowStatusBroadcasts();
      await bootStep('plugin install and registration', installAndRegisterPlugins);
    }
    markBoot('plugins-registered');
  
    // PRD-084-R2 §0.2: the child is forked with AGNT_SKIP_DB_INIT=1 and trusts
    // this process to own schema init — awaiting dbReady IS the ordering
    // guarantee. dbReady never rejects (it catches internally).
    const workflowProcess = benchMode ? Promise.resolve() : dbReady.then(startWorkflowProcess);
  
    await loadOrchestratorTools();
    markBoot('orchestrator-tools-ready');
  
    await Promise.all([independentSteps, workflowProcess]);
    markBoot('deferred-init-done');
    logBootSummary();
    announceBootFinished();
  
    // If this boot is the back half of a supervisor-sanctioned restart,
    // consume its one-shot receipt and log measured recovery diagnostics.
    RestartManager.consumeRestartManifest().catch((err) =>
      console.warn('[Server] Restart manifest consumption failed (non-fatal):', err.message)
    );
  }
  
  /** Fork the workflow process and re-arm the workflows that were active. Never throws. */
  async function startWorkflowProcess() {
    // Each account's signed licence is fetched when its session arrives; a free
    // licence switches off its workflows with paid triggers (licenceEnforcer.js).
    startLicenceEnforcer({
      listActive: () => WorkflowModel.findByStatusBatch(['listening', 'running', 'queued'], 10000, 0),
      deactivate: (id, userId) => WorkflowProcessBridge.deactivateWorkflow(id, userId),
    });
    console.log('Spawning workflow process...');
    try {
      await WorkflowProcessBridge.spawn();
      markBoot('workflow-process-ready');
      console.log('Workflow process spawned successfully');
      // Restart active workflows - workflow process waits for DB readiness
      // before accepting messages, so no arbitrary delay needed
      console.log('Starting workflow restart...');
      WorkflowProcessBridge.restartActiveWorkflows()
        .then(() => markBoot('workflows-rearmed'))
        .catch((error) => {
          console.error('Error restarting active workflows:', error);
        });
    } catch (error) {
      // The bridge re-arms by itself if this child reports ready later.
      console.error('Failed to spawn workflow process:', error);
      console.error('Server will continue running but workflows will not be available');
    }
  }
  
  /** Wire real-time workflow status broadcasts to connected clients. */
  function wireWorkflowStatusBroadcasts() {
    WorkflowProcessBridge.onStatusUpdate((workflowId, statusData) => {
      const event = RealtimeEvents.WORKFLOW_STATUS_CHANGED;
      const payload = {
        id: workflowId,
        status: statusData.status,
        isActive: statusData.isActive,
        timestamp: new Date().toISOString(),
      };
      if (statusData.userId) {
        broadcastToUser(statusData.userId, event, payload);
      } else {
        broadcast(event, payload);
      }
    });
  }
  return { bootStep, deferredInit, startWorkflowProcess, wireWorkflowStatusBroadcasts };
}
