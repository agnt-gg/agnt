import { EventEmitter } from 'events';
import db from '../models/database/index.js';
import { dbRunWithRetry } from '../models/database/index.js';
import ProcessWorker from './ProcessWorker.js';
import WorkflowModel from '../models/WorkflowModel.js';
import TriggerWakeModel from '../models/TriggerWakeModel.js';
import EmailReceiver from '../tools/triggers/EmailReceiver.js';
import WebhookReceiver from '../tools/triggers/WebhookReceiver.js';
import { registerWebhookReceiver } from '../utils/webhookReceiverRegistry.js';
import { admitWorkflow } from './workflowAdmission.js';
import { isAutonomous } from '../services/auth/planLimits.js';
import { credentialUserId } from '../services/auth/tenantOwnership.js';

class ProcessManager extends EventEmitter {
  constructor(numWorkers = 8, webhookPort = 3001) {
    super();
    this.queue = [];
    this.workers = new Array(numWorkers).fill(null).map(() => new ProcessWorker(this));
    this.activeWorkflows = new Map();
    this.pendingWorkflows = new Set();
    this.enqueuingWorkflows = new Set();
    this.maxConcurrentWorkflows = 100; // Limit total active workflows to prevent resource exhaustion
    this.EmailReceiver = new EmailReceiver(this);
    this.WebhookReceiver = new WebhookReceiver(this, webhookPort);
    registerWebhookReceiver(this.WebhookReceiver);
  }

  // PUBLIC METHODS
  async activateWorkflow(workflow, userId, triggerData) {
    const workflowId = workflow.id;

    if (this._isWorkflowInQueueOrActive(workflowId)) {
      console.log(`Workflow ${workflowId} is already queued, active, pending, or being enqueued`);
      // `code` exists so callers can tell these apart without matching on the
      // message text. The route handler maps ALREADY_ACTIVE to 409 and anything
      // else to 500; without it the only discriminator would be this English
      // sentence, which is the kind of coupling that silently stops working the
      // first time someone rewords it.
      return {
        error: 'Workflow is already queued or running',
        code: 'ALREADY_ACTIVE',
        workflowId: workflowId,
      };
    }

    // Plan: paid triggers, timer interval, how many may run (workflowAdmission.js).
    const admission = await admitWorkflow(workflow, userId, { liveAutonomous: this.liveAutonomousCount(userId, workflowId) });
    if (!admission.ok) {
      console.log(`Workflow ${workflowId} not started: ${admission.error}`);
      return { error: admission.error, code: admission.code, triggers: admission.triggers, workflowId };
    }

    // Check concurrent workflow limit
    if (this.activeWorkflows.size >= this.maxConcurrentWorkflows) {
      console.log(`Max concurrent workflows (${this.maxConcurrentWorkflows}) reached. Queuing workflow ${workflowId}.`);
      // Still queue it, but log the limit for monitoring
    }

    try {
      this.queue.push({ workflow, userId, triggerData, activation: 'user' });
      console.log(`Workflow ${workflowId} scheduled to queue for execution. Queue length: ${this.queue.length}`);
      await this._updateWorkflowStatus(workflowId, 'queued');
      this.emit('workAdded');
      this.assignWorkToWorkers();
      this.EmailReceiver.startPolling();
      this.WebhookReceiver.startPolling();
      return {
        message: 'Workflow queued for execution',
        workflowId: workflowId,
      };
    } catch (error) {
      console.error(`Error enqueueing workflow ${workflowId}:`, error);
      return { error: 'Failed to enqueue workflow', code: 'ENQUEUE_FAILED', workflowId: workflowId };
    }
  }
  /**
   * How many automatic workflows this owner already has live or queued, not
   * counting `exceptId`. Owners are compared as the account that holds the
   * plan (a team workspace counts against its instance owner).
   */
  liveAutonomousCount(userId, exceptId) {
    const owner = credentialUserId(userId);
    const ids = new Set();
    for (const [id, engine] of this.activeWorkflows) {
      if (id !== exceptId && credentialUserId(engine?.userId) === owner && isAutonomous(engine?.workflow)) ids.add(id);
    }
    for (const job of this.queue) {
      const id = job?.workflow?.id;
      if (id && id !== exceptId && credentialUserId(job.userId) === owner && isAutonomous(job.workflow)) ids.add(id);
    }
    return ids.size;
  }

  async deactivateWorkflow(workflowId, userId) {
    console.log(`Attempting to stop workflow ${workflowId}`);

    // Remove from queue if present
    this.queue = this.queue.filter((job) => job.workflow.id !== workflowId);

    // Stop active workflow
    const workflowEngine = this.activeWorkflows.get(workflowId);
    if (workflowEngine) {
      await workflowEngine.stopWorkflowListeners();
      this.activeWorkflows.delete(workflowId);

      // Explicitly unregister webhook
      if (this.WebhookReceiver) {
        await this.WebhookReceiver.unregisterWebhook(workflowId);
      }
    }

    // Stop any worker processing this workflow
    for (const worker of this.workers) {
      if (worker.currentWorkflow && worker.currentWorkflow.id === workflowId) {
        await worker.stopCurrentProcessing();
      }
    }

    // Update workflow status
    await this._updateWorkflowStatus(workflowId, 'stopped');

    // The user switched it off, so its saved fire times are no longer
    // promises. (A process shutdown never comes through here — those rows must
    // survive a sleep.) Failure is harmless: tenant_due_work already ignores
    // triggers of stopped workflows, and the next activation re-anchors.
    try {
      await TriggerWakeModel.deleteForWorkflow(workflowId);
    } catch (error) {
      console.error(`Could not clear saved trigger times for ${workflowId}:`, error.message);
    }

    // Emit status update
    this.emit('workflowStatusUpdate', workflowId, {
      status: 'stopped',
      isActive: false,
      userId,
      queueLength: this.queue.length,
      activeWorkflowsCount: this.activeWorkflows.size,
      workersCount: this.workers.length,
      busyWorkersCount: this.workers.filter((w) => w.isBusy).length,
    });

    // Release resources
    this.releaseResources();

    console.log(`Workflow ${workflowId} stopped`);
    return { message: 'Workflow stopped', isActive: false };
  }
  async fetchWorkflowState(workflowId, userId) {
    const workflowEngine = this.activeWorkflows.get(workflowId);
    if (workflowEngine) {
      let status;
      if (workflowEngine.stopRequested) {
        status = 'stopped';
      } else if (workflowEngine.isRunning) {
        status = 'running';
      } else {
        status = 'listening';
      }

      return {
        status: status,
        outputs: workflowEngine.outputs || {},
        errors: workflowEngine.errors || {},
        currentNodeId: workflowEngine.currentNodeId,
        activeEdges: Array.from(workflowEngine.activeEdges || []),
        queueLength: this.queue.length,
        activeWorkflowsCount: this.activeWorkflows.size,
        workersCount: this.workers.length,
        busyWorkersCount: this.workers.filter((w) => w.isBusy).length,
      };
    } else if (this.queue.some((job) => job.workflow.id === workflowId)) {
      return {
        status: 'queued',
        queueLength: this.queue.length,
        activeWorkflowsCount: this.activeWorkflows.size,
        workersCount: this.workers.length,
        busyWorkersCount: this.workers.filter((w) => w.isBusy).length,
      };
    } else {
      return dbRunWithRetry(() => {
        return new Promise((resolve, reject) => {
          db.get('SELECT status FROM workflows WHERE id = ? AND user_id = ?', [workflowId, userId], (err, row) => {
            if (err) reject(err);
            else if (!row) resolve({ status: 'Not Found' });
            else
              resolve({
                status: row.status,
                queueLength: this.queue.length,
                activeWorkflowsCount: this.activeWorkflows.size,
                workersCount: this.workers.length,
                busyWorkersCount: this.workers.filter((w) => w.isBusy).length,
              });
          });
        });
      });
    }
  }
  async restartActiveWorkflows() {
    try {
      console.log('Restarting active workflows...');
      const batchSize = 100; // Smaller batches for better responsiveness
      let offset = 0;
      let totalQueued = 0;

      while (true) {
        const activeWorkflows = await dbRunWithRetry(() =>
          WorkflowModel.findByStatusBatch(['listening', 'running', 'queued'], batchSize, offset)
        );
        if (activeWorkflows.length === 0) break;

        for (const workflowData of activeWorkflows) {
          const workflow = JSON.parse(workflowData.workflow_data);
          workflow.id = workflowData.id;

          // Restoring is starting: the same admission as switching it on.
          // A workflow that may not run is switched off, not left "listening".
          const admission = await admitWorkflow(workflow, workflowData.user_id, { restore: true, liveAutonomous: this.liveAutonomousCount(workflowData.user_id, workflow.id) });
          if (admission.pending) console.log(`Workflow ${workflow.id} restored pending a licence check at login`);
          if (!admission.ok) {
            console.log(`Workflow ${workflow.id} not restored: ${admission.error}`);
            await this._updateWorkflowStatus(workflow.id, 'stopped').catch((error) => console.error(`Could not stop ${workflow.id}:`, error.message));
            continue;
          }

          // Queue the workflow for restart instead of immediately activating.
          // 'restore', not 'user': the workflow was already on, so triggers
          // resume their saved schedule and fire-on-start does not fire again.
          this.queue.push({ workflow, userId: workflowData.user_id, triggerData: null, activation: 'restore' });
          totalQueued++;
        }

        offset += batchSize;
        console.log(`Queued ${totalQueued} workflows for restart so far...`);

        // Yield after each batch to prevent blocking
        await new Promise((resolve) => setImmediate(resolve));
      }

      console.log(`Queued ${totalQueued} workflows for restart. Beginning processing...`);

      // Reset stale error workflows to stopped — they aren't running and shouldn't
      // appear as active in the frontend panel
      try {
        await dbRunWithRetry(() => {
          return new Promise((resolve, reject) => {
            db.run("UPDATE workflows SET status = 'stopped' WHERE status = 'error'", (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
        });
        console.log('Reset stale error workflows to stopped');
      } catch (err) {
        console.error('Error resetting stale error workflows:', err);
      }

      // Start polling for restarted workflows
      if (totalQueued > 0) {
        this.EmailReceiver.startPolling();
        this.WebhookReceiver.startPolling();
      }

      this.assignWorkToWorkers();
    } catch (error) {
      console.error('Error queuing workflows for restart:', error);
    }
  }
  assignWorkToWorkers() {
    console.log(`Processing queue. Queue length: ${this.queue.length}`);
    let assignedCount = 0;

    this.workers.forEach((worker, index) => {
      while (!worker.isBusy && this.queue.length > 0) {
        const job = this.queue.shift();
        console.log(`Worker ${index} processing workflow ${job.workflow.id}`);
        worker.handleWorkflowTrigger(job, this.activeWorkflows);
        assignedCount++;
      }
    });

    console.log(`Assigned ${assignedCount} workflows to workers`);

    // If there are still items in the queue, schedule another round of assignments
    if (this.queue.length > 0) {
      setTimeout(() => this.assignWorkToWorkers(), 1000); // Adjust timeout as needed
    }
  }
  releaseResources() {
    // Only stop polling if there are no active workflows and no queued workflows
    if (this.activeWorkflows.size === 0 && this.queue.length === 0) {
      this.EmailReceiver.stopPolling();
      this.WebhookReceiver.shutdown();
    }
  }

  // PRIVATE METHODS
  async _updateWorkflowStatus(workflowId, status) {
    return dbRunWithRetry(() => {
      return new Promise((resolve, reject) => {
        db.run('UPDATE workflows SET status = ? WHERE id = ?', [status, workflowId], (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    });
  }
  _isWorkflowInQueueOrActive(workflowId) {
    // return (
    //   this.queue.some((job) => job.workflow.id === workflowId) ||
    //   (this.activeWorkflows.has(workflowId) &&
    //     this.activeWorkflows.get(workflowId).isRunning)
    // );
    return (
      this.queue.some((job) => job.workflow.id === workflowId) ||
      this.activeWorkflows.has(workflowId) ||
      this.pendingWorkflows.has(workflowId) ||
      this.enqueuingWorkflows.has(workflowId)
    );
  }
}

export default new ProcessManager();
