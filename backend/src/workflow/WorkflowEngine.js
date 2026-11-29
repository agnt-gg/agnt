import { registerDefaultPort } from '../utils/runtimePorts.js';
import EventEmitter from 'events';
import dotenv from 'dotenv';
import WorkflowModel from '../models/WorkflowModel.js';
import { dbRunWithRetry } from '../models/database/index.js';
import ToolConfig from '../tools/ToolConfig.js';
import NodeExecutor from './NodeExecutor.js';
import EdgeEvaluator from './EdgeEvaluator.js';
import ParameterResolver from './ParameterResolver.js';
import Counter from '../tools/library/utilities/counter.js';
import ExecutionModel from '../models/ExecutionModel.js';
import AuthManager from '../services/auth/AuthManager.js';
import { createPluginAi } from '../services/ai/pluginAi.js';
import runWorkflowAction from '../tools/library/controls/run-workflow.js';
import { assertWorkflowShape } from './validateWorkflowShape.js';
import { normalizeWorkflowShape } from './normalizeWorkflowShape.js';
import { hostedWorkflowRunRefusal } from '../services/auth/tenantOwnership.js';
import { runActorFor } from '../services/authorization/runActor.js';

dotenv.config();

// How many finalized execution ids one engine instance remembers. Purely a
// redundant-write fast path in front of the SQL terminal guard, so the only
// requirement is that it comfortably covers the in-flight writes of a single
// run rather than the engine's whole lifetime.
const FINALIZED_EXECUTION_CACHE_LIMIT = 100;

class WorkflowEngine extends EventEmitter {
  /** Whose isolation, team policy and audit every node runs under. Data and credentials stay on userId. */
  get runActor() {
    return this.actorId || this.userId;
  }

  constructor(workflow, workflowId, userId, isSubWorkflow = false, parentInputData = {}) {
    super();

    // Rows predating save-time validation are already in every database, and
    // /workflows/import and direct DB writes never passed through it. Fail here
    // with a message that names the node and the field, instead of the
    // TypeError this used to raise several lines below.
    assertWorkflowShape(workflow, `Workflow ${workflowId}`);
    // Rows saved before trigger categories were inferred (normalizeWorkflowShape) still arm correctly.
    workflow = normalizeWorkflowShape(workflow).workflow;
    // Plugin triggers register at runtime; a node naming one is a trigger even without its category.
    if (workflow.nodes?.some((node) => !node?.category && node?.type && ToolConfig.triggers?.[node.type])) {
      workflow = { ...workflow, nodes: workflow.nodes.map((node) => (!node?.category && node?.type && ToolConfig.triggers?.[node.type] ? { ...node, category: 'trigger' } : node)) };
    }

    // Both collections are iterated unconditionally (nodes in
    // _initializeNodeNameMapping, edges in _findStartNodes). A blank draft is
    // savable, so normalise rather than demand them.
    this.workflow = {
      ...workflow,
      nodes: Array.isArray(workflow.nodes) ? workflow.nodes : [],
      edges: Array.isArray(workflow.edges) ? workflow.edges : [],
    };
    this.workflowId = workflowId;
    this.userId = userId;
    // The person running it, when that is not userId (runActor.js): a sub-workflow inherits the actor of
    // the node that started it; the workflow process sets it for a top-level run from who switched the
    // workflow on (ProcessWorker). null = userId acts.
    const inherited = runActorFor(userId);
    this.actorId = inherited !== userId ? inherited : null;
    this.receivers = {};
    // A one-shot run ("Run now", WorkflowService.runWorkflowOnce): runs once from its trigger node(s) and
    // never changes the workflow's switched-on state.
    this.oneShot = false;
    this.isListening = false;
    this.stopRequested = false;
    this.stopReason = null;
    // F2/F3: executions this engine instance has already finalized. Terminal
    // rows finalize once — a later stop/complete write for the same execution
    // is suppressed here and refused again by the ExecutionModel guard.
    //
    // Bounded: a listening engine is long-lived and finalizes one entry per
    // run, so an unbounded set grows for the life of the process. The SQL
    // guard in ExecutionModel.update is the authoritative check — this set is
    // only a fast path that skips a redundant UPDATE, so evicting the oldest
    // entries costs nothing but a no-op round trip on an ancient execution.
    this.finalizedExecutions = new Set();
    this.triggerQueue = [];
    this.outputs = {};
    this.errors = {};
    this.currentTriggerData = null;
    this.sheetsReceiver = null;
    this.triggerListeners = new Map();
    this.timerIntervals = new Map();
    // How this engine was started: 'user' (switched on) or 'restore' (re-armed
    // at boot). ProcessWorker sets it; triggers read it. See trigger-timer.js.
    this.activation = 'user';
    this.activeEdges = new Set();
    this.nodeExecutionCounts = new Map();
    this.edgeIterations = new Map();
    this.globalMaxIterations = 100;
    this.nodeNameToId = new Map();
    this.DB = {};
    this._initializeNodeNameMapping();
    this.nodeExecutor = new NodeExecutor(this);
    this.edgeEvaluator = new EdgeEvaluator(this);
    this.parameterResolver = new ParameterResolver(this);
    this.isSubWorkflow = isSubWorkflow;
    this.parentInputData = parentInputData;
  }

  // PUBLIC METHODS
  async getAuth(providerId) {
    return AuthManager.getValidAccessToken(this.userId, providerId);
  }

  /** The account's AI, for plugin tools and nodes (services/ai/pluginAi.js). */
  get ai() {
    return (this._ai ||= createPluginAi(() => this.userId, this));
  }

  async setupWorkflowListeners() {
    if (!this.workflow?.nodes) {
      throw new Error(`Invalid workflow data for workflow ${this.workflowId}`);
    }
    // Set isListening BEFORE setup to handle race condition where webhooks
    // can arrive during trigger registration
    this.isListening = true;
    await this._setupTriggerListeners();
    console.log(`Workflow ${this.workflowId} is now listening for events`);
  }
  async processWorkflowTrigger(triggerData, options = {}) {
    // A team workspace's workflows run as the instance owner; see hostedWorkflowRunRefusal.
    const {currentTeamExecution}=await import('../services/authorization/TeamExecutionContext.js');
    const refusal=hostedWorkflowRunRefusal(this.userId, Boolean(currentTeamExecution()));
    if(refusal)throw new Error(refusal);
    console.log(`Received trigger for workflow ${this.workflowId}`);

    // F1: late events are prevented at the door. A trigger that arrives after
    // stop is rejected instead of being queued or executed — this covers the
    // queue path AND the synchronous waitForCompletion path, which previously
    // bypassed these flags entirely.
    //
    // Deliberately keyed on stopRequested ALONE, not on `!isListening`. An
    // engine that never armed listeners is not a stopped engine: sub-workflow
    // engines and direct programmatic callers construct an engine and drive it
    // straight through this method without ever calling
    // setupWorkflowListeners(). Rejecting on `!isListening` would refuse those
    // legitimate first runs, and it buys nothing — stopWorkflowListeners() is
    // the only thing that has to be enforced here, and it always sets
    // stopRequested.
    if (this.stopRequested) {
      console.log(`Rejecting trigger for workflow ${this.workflowId}: workflow stopped`);
      return {
        accepted: false,
        rejected: true,
        reason: 'workflow-stopped',
        message: 'Workflow is stopped; trigger rejected',
      };
    }

    if (options.waitForCompletion) {
      console.log(`Processing synchronous trigger for workflow ${this.workflowId}`);
      return await this._executeWorkflow(triggerData);
    }

    this.triggerQueue.push(triggerData);
    if (!this.isRunning) {
      return await this._handleTriggerQueue();
    }
  }
  async stopWorkflowListeners() {
    this.stopRequested = true;
    this.isListening = false;
    this.isRunning = false;
    // F1: queued starts do not survive stop. Anything already waiting in the
    // trigger queue is dropped, not silently retained to fire on a later
    // start of the same engine.
    this.triggerQueue = [];
    // F1: an external stop (POST /workflows/:id/stop → deactivateWorkflow) has
    // no stop-workflow node to name a reason. Record one instead of letting
    // downstream code write `undefined` into logs and result envelopes.
    if (!this.stopReason) {
      this.stopReason = 'Workflow stopped by user request (stop/deactivate)';
    }
    for (const receiver of Object.values(this.receivers)) {
      if (receiver.unsubscribe) {
        await receiver.unsubscribe();
      }
      if (receiver.stop) {
        await receiver.stop();
      }
      // Some receivers (e.g. the Discord/Slack plugin receivers) expose a
      // teardown() that destroys their live gateway client instead of
      // stop()/unsubscribe(). Call it so the socket is actually closed on stop.
      if (receiver.teardown) {
        await receiver.teardown();
      }
    }
    for (const timerId of this.timerIntervals.values()) {
      clearInterval(timerId);
    }
    this.timerIntervals.clear();

    Counter.reset();

    await this._updateWorkflowStatus('stopped');
  }
  async updateWorkflowStatus(status) {
    await this._updateWorkflowStatus(status);
  }

  // PRIVATE METHODS
  async _setupTriggerListeners() {
    const triggerNodes = this.workflow.nodes.filter((node) => node.category === 'trigger');
    const failed = [];

    for (const node of triggerNodes) {
      let triggerSetup = false;

      // Try file-based trigger first (from triggers subdirectory). Only a
      // MISSING module falls back to ToolConfig; a trigger that exists and fails
      // to set up has already recorded its error, and must not be quietly
      // replaced by a legacy setup that "works" against a retired relay.
      let trigger = null;
      try {
        trigger = (await import(`../tools/library/triggers/${node.type}.js`)).default;
      } catch (importError) {
        console.log(`○ File-based trigger not found for ${node.type}, trying ToolConfig`);
        console.log(`Import error details:`, importError.message);
      }
      if (trigger && typeof trigger.setup === 'function') {
        triggerSetup = true;
        try {
          await trigger.setup(this, node);
          console.log(`✓ Using file-based trigger setup for ${node.type}`);
        } catch (error) {
          console.error(`Error setting up trigger ${node.type}: ${error.message}`);
          this._updateNodeError(node.id, error.message);
          failed.push(node);
        }
      }

      // Backward compatibility: fall back to ToolConfig
      if (!triggerSetup) {
        const triggerConfig = ToolConfig.triggers[node.type];
        if (triggerConfig && triggerConfig.setup) {
          try {
            await triggerConfig.setup(this, node);
            console.log(`○ Using ToolConfig trigger setup for ${node.type}`);
          } catch (error) {
            console.error(`Error setting up trigger node ${node.id}: ${error.message}`);
            this._updateNodeError(node.id, error.message);
            this.emit('workflowError', { nodeId: node.id, error: error.message });
            await this._updateWorkflowStatus('error');
          }
        } else {
          // A trigger node with no registered setup means the workflow would sit
          // in 'listening' while actually dead. Fail loud so it surfaces in the
          // UI instead of silently dropping events (e.g. plugin not installed).
          const errorMessage = `No setup function found for trigger type: ${node.type} — trigger is NOT armed (is the plugin installed and loaded?)`;
          console.error(errorMessage);
          this._updateNodeError(node.id, errorMessage);
          this.emit('workflowError', { nodeId: node.id, error: errorMessage });
          await this._updateWorkflowStatus('error');
        }
      }
    }

    // After setting up all triggers, check if there are any errors
    if (Object.keys(this.errors).length > 0) {
      const errorMessage = Object.values(this.errors).join('; ');
      this.emit('workflowError', {
        globalError: errorMessage,
        nodeErrors: this.errors,
      });
      await this._updateWorkflowStatus('error');
      // Set isListening to false on error since we set it to true before setup
      this.isListening = false;
    }
  }
  async _executeWorkflow(triggerData) {
    console.log(`Executing workflow ${this.workflowId} with trigger data:`, JSON.stringify(triggerData));

    const executionId = await dbRunWithRetry(() => ExecutionModel.create(this.workflowId, this.userId, this.workflow.name));
    this.currentExecutionId = executionId;
    let executionLog = '';
    let totalCreditsUsed = 0;

    try {
      await this._updateWorkflowStatus('running');
      executionLog += `Workflow execution started.\n`;

      this.outputs = {};
      this.errors = {};
      this.currentTriggerData = triggerData;
      this.activeEdges.clear();

      // Merge triggerData with parentInputData for sub-workflows
      // You can use {{trigger}} and {{input}} in the sub-workflow to access the merged data
      if (this.isSubWorkflow) {
        const mergedData = { ...this.parentInputData, ...triggerData };
        this.currentTriggerData = {
          trigger: mergedData,
          input: mergedData,
        };
      } else {
        this.currentTriggerData = {
          trigger: triggerData,
          input: triggerData,
        };
      }

      const nodeMap = new Map(this.workflow.nodes.map((node) => [node.id, node]));
      const edgeMap = new Map();

      for (const edge of this.workflow.edges) {
        if (!edgeMap.has(edge.start.id)) {
          edgeMap.set(edge.start.id, []);
        }
        edgeMap.get(edge.start.id).push(edge);
      }

      let startNodes;
      if (this.oneShot) {
        // Run now: start at the trigger node(s) whatever the input, no event has to match.
        startNodes = this.workflow.nodes.filter((node) => node.category === 'trigger');
        if (startNodes.length === 0) startNodes = this._findStartNodes();
        if (startNodes.length === 0) throw new Error('This workflow has no node to start from');
      } else if (this.isSubWorkflow) {
        startNodes = this._findStartNodes();
        if (startNodes.length === 0) {
          throw new Error('No valid start nodes found for sub-workflow');
        }
      } else {
        // For main workflows, find matching trigger nodes using file-based validation
        startNodes = [];
        for (const node of this.workflow.nodes) {
          if (node.category !== 'trigger') continue;

          let isValid = false;

          // Try file-based trigger validation first
          try {
            const triggerModule = await import(`../tools/library/triggers/${node.type}.js`);
            const trigger = triggerModule.default;
            if (trigger && typeof trigger.validate === 'function') {
              isValid = await trigger.validate(triggerData, node);
            }
          } catch (error) {
            // Fall back to ToolConfig validation for backward compatibility
            const triggerConfig = ToolConfig.triggers[node.type];
            if (triggerConfig && triggerConfig.validate) {
              isValid = triggerConfig.validate(triggerData, node);
            } else {
              // No validation available, assume valid
              isValid = true;
            }
          }

          if (isValid) {
            startNodes.push(node);
          }
        }

        if (startNodes.length === 0) {
          console.warn('No matching trigger node found for the incoming data. Using first node as start.');
          startNodes.push(this.workflow.nodes[0]);
        }
      }

      for (const startNode of startNodes) {
        executionLog += `Starting execution with node: ${startNode.id} (${startNode.text})\n`;

        const startNodeResult = await this.nodeExecutor.executeNode(startNode, triggerData);
        if (startNodeResult.error) {
          this._updateNodeError(startNode.id, startNodeResult.error);
        }

        console.log('START NODE RESULT', startNodeResult);

        // IF CREDITS ARE INSUFFICIENT, UPDATE EXECUTION STATUS AND RETURN ERROR
        if (startNodeResult.error && startNodeResult.error.includes('Insufficient credits')) {
          await this._finalizeExecution(this.currentExecutionId, 'insufficient-credits', executionLog, totalCreditsUsed);

          // stop any trigger listeners
          await this.stopWorkflowListeners();

          await this._updateWorkflowStatus('insufficient-credits');

          return {
            success: false,
            outputs: {},
            errors: { globalError: 'Insufficient credits' },
            creditsUsed: totalCreditsUsed,
          };
        }

        let currentNodeData = startNodeResult;
        const executionQueue = [startNode.id];
        // PRD-034: the start node was already executed above with the raw
        // trigger payload. The queue is seeded with its id only so the edge
        // evaluation below runs for it — its first dequeue must REUSE that
        // result instead of executing the node a second time. Re-executing
        // double-logged every trigger node (two nodeExecution rows per run,
        // the second with a degenerate `{timestamp, error: null}` input) and
        // re-ran side effects when the fallback start node was an action.
        let startNodeResultConsumed = false;

        // // Initialize with trigger data directly
        // let currentNodeData = this.currentTriggerData;
        // const executionQueue = [startNode.id];

        this.nodeExecutionCounts.clear();
        this.edgeIterations.clear();

        // Track time for adaptive yielding
        let lastYieldTime = Date.now();

        while (executionQueue.length > 0) {
          // Yield to event loop every 50ms OR at each node (whichever comes first)
          const now = Date.now();
          if (now - lastYieldTime >= 50) {
            await new Promise((resolve) => setImmediate(resolve));
            lastYieldTime = Date.now();
          }

          const nodeId = executionQueue.shift();
          const node = nodeMap.get(nodeId);
          executionLog += `Executing node: ${node.id} (${node.text})\n`;

          let nodeResult;

          if (this.stopRequested) {
            console.log(`Workflow stopped: ${this.stopReason}`);
            executionLog += `Workflow stopped: ${this.stopReason}\n`;
            await this.stopWorkflowListeners();
            await this._updateWorkflowStatus('stopped');
            // F2: canonical terminal status; the human-readable reason stays
            // in executionLog (appended above), never in the status column.
            await this._finalizeExecution(this.currentExecutionId, 'stopped', executionLog, totalCreditsUsed);
            return {
              success: true,
              outputs: this.outputs,
              errors: this.errors,
              stopped: true,
              reason: this.stopReason,
              creditsUsed: totalCreditsUsed,
            };
          }

          if (!startNodeResultConsumed && nodeId === startNode.id) {
            // First dequeue of the start node — reuse the result from the
            // execution above (PRD-034). Preserve stop-workflow semantics
            // without re-executing.
            startNodeResultConsumed = true;
            nodeResult = startNodeResult;
            if (node.type === 'stop-workflow') {
              console.log(`Stop Workflow node encountered: ${node.id}`);
              executionLog += `Stop Workflow node encountered: ${node.id}\n`;
              this.stopRequested = true;
              this.stopReason = 'Stop Workflow node encountered';
              break;
            }
          } else if (node.type === 'stop-workflow') {
            console.log(`Stop Workflow node encountered: ${node.id}`);
            executionLog += `Stop Workflow node encountered: ${node.id}\n`;
            this.stopRequested = true;
            this.stopReason = 'Stop Workflow node encountered';

            // Execute the stop-workflow node
            nodeResult = await this.nodeExecutor.executeNode(node, currentNodeData);

            // Break the execution loop
            break;
          } else if (node.type === 'run-workflow') {
            nodeResult = await runWorkflowAction.execute(
              {
                ...this.parameterResolver.resolveParameters(node.parameters),
                nodeId: node.id,
              },
              currentNodeData,
              this
            );
            // Store the entire sub-workflow result
            this.outputs[node.id] = nodeResult.outputs;
            if (nodeResult.errors && Object.keys(nodeResult.errors).length > 0) {
              this.errors[node.id] = nodeResult.errors;
            }
            executionLog += `Sub-workflow execution completed for node ${node.id}: ${nodeResult.message || 'No message'}\n`;
            currentNodeData = nodeResult.outputs; // Pass sub-workflow outputs to next node
          } else {
            nodeResult = await this.nodeExecutor.executeNode(node, currentNodeData);
          }

          if (nodeResult.error) {
            this._updateNodeError(node.id, nodeResult.error);
            executionLog += `Error in node ${node.id}: ${nodeResult.error}\n`;

            // Check for insufficient credits and stop the workflow if detected
            if (nodeResult.error.includes('Insufficient credits')) {
              await this._updateWorkflowStatus('insufficient-credits');
              await this._finalizeExecution(this.currentExecutionId, 'insufficient-credits', executionLog, totalCreditsUsed);
              return {
                success: false,
                outputs: this.outputs,
                errors: this.errors,
                creditsUsed: totalCreditsUsed,
              };
            }
          }
          currentNodeData = nodeResult;

          const edges = edgeMap.get(nodeId) || [];
          for (const edge of edges) {
            const edgeIterations = this.edgeIterations.get(edge.id) || 0;
            executionLog += `Edge ${edge.id} iterations: ${edgeIterations}\n`;

            const resolvedMaxIterations = edge.maxIterations ? this.parameterResolver.resolveTemplate(edge.maxIterations) : 'Infinity';
            const edgeMaxIterations = resolvedMaxIterations === 'Infinity' ? Infinity : parseInt(resolvedMaxIterations) || Infinity;

            executionLog += `Edge ${edge.id} max iterations: ${edgeMaxIterations}\n`;
            if (edgeMaxIterations !== Infinity && edgeIterations >= edgeMaxIterations) {
              executionLog += `Max iterations (${edgeMaxIterations}) reached for edge ${edge.id}. Skipping.\n`;
              continue;
            }

            if (this.edgeEvaluator.evaluateEdgeCondition(edge, currentNodeData)) {
              executionQueue.push(edge.end.id);
              this.activeEdges.add(edge.id);
              this.edgeIterations.set(edge.id, edgeIterations + 1);
              executionLog += `Edge ${edge.id} condition met. Queuing next node: ${edge.end.id}\n`;
            }
          }

          if (this.edgeIterations.size > 0 && Math.max(...this.edgeIterations.values()) > this.globalMaxIterations) {
            executionLog += `Global max iterations (${this.globalMaxIterations}) reached. Stopping execution.\n`;
            break;
          }
        }

        if (this.stopRequested) {
          console.log(`Workflow stopped: ${this.stopReason}`);
          executionLog += `Workflow stopped: ${this.stopReason}\n`;
          await this.stopWorkflowListeners();
          await this._updateWorkflowStatus('stopped');
          // F2: canonical terminal status; reason remains in executionLog.
          await this._finalizeExecution(this.currentExecutionId, 'stopped', executionLog, totalCreditsUsed);
          return {
            success: true,
            outputs: this.outputs,
            errors: this.errors,
            stopped: true,
            reason: this.stopReason,
            creditsUsed: totalCreditsUsed,
          };
        }
      }

      totalCreditsUsed = await ExecutionModel.getTotalCreditsUsed(executionId);

      if (Object.keys(this.errors).length > 0) {
        this.emit('workflowError', this.errors);
        await this._updateWorkflowStatus('error');
        executionLog += `Workflow completed with errors.\n`;
      } else if (!this.stopRequested) {
        await this._updateWorkflowStatus('listening');
        executionLog += `Workflow completed successfully.\n`;
      }

      // Update the workflow execution with the total credits used
      await this._finalizeExecution(executionId, Object.keys(this.errors).length > 0 ? 'error' : 'completed', executionLog, totalCreditsUsed);

      return {
        success: Object.keys(this.errors).length === 0,
        outputs: this.outputs,
        errors: this.errors,
        creditsUsed: totalCreditsUsed,
      };
    } catch (error) {
      console.error(`Error executing workflow ${this.workflowId}:`, error);
      executionLog += `Fatal error: ${error.message}\n`;
      totalCreditsUsed = await ExecutionModel.getTotalCreditsUsed(executionId);
      await this._finalizeExecution(executionId, 'error', executionLog, totalCreditsUsed);
      await this._updateWorkflowStatus('error');
      return {
        success: false,
        outputs: {},
        errors: { globalError: error.message },
        creditsUsed: totalCreditsUsed,
      };
    }
  }
  async _handleTriggerQueue() {
    if (this.isRunning || this.triggerQueue.length === 0 || this.stopRequested) return;

    this.isRunning = true;

    // Process queue without blocking - run asynchronously
    (async () => {
      while (this.triggerQueue.length > 0 && !this.stopRequested) {
        const triggerData = this.triggerQueue.shift();
        try {
          await this._executeWorkflow(triggerData);
        } catch (error) {
          console.error(`Error processing trigger for workflow ${this.workflowId}:`, error);
          this.emit('workflowError', { globalError: error.message });
        }
      }
      this.isRunning = false;

      // After all triggers processed, restore 'listening' status if the workflow
      // is still alive. Execution errors are recorded in ExecutionModel — the
      // workflow status should reflect its operational state (listening for triggers),
      // not the result of the last execution.
      if (!this.stopRequested && this.isListening) {
        await this._updateWorkflowStatus('listening');
      }

      // Check if more items were added while processing
      if (this.triggerQueue.length > 0) {
        setImmediate(() => this._handleTriggerQueue());
      }
    })();

    // Return immediately without waiting
    return { success: true, message: 'Trigger queued for processing' };
  }
  async _updateWorkflowStatus(status) {
    if (this.oneShot) return; // a one-shot run leaves the switched-on state alone
    try {
      await dbRunWithRetry(() => WorkflowModel.updateStatus(this.workflowId, status));
      // Emit statusChanged so ProcessWorker can broadcast to frontend
      this.emit('statusChanged', status);
    } catch (error) {
      console.error(`Error updating workflow status: ${error.message}`);
      throw error;
    }
  }
  // F2/F3: one terminal write per execution. Returns the number of rows the
  // database actually changed, so a caller can tell a real finalize from a
  // write the terminal guard refused.
  async _finalizeExecution(executionId, status, log, creditsUsed) {
    if (this.finalizedExecutions.has(executionId)) return 0;
    const changes = await dbRunWithRetry(() => ExecutionModel.update(executionId, status, log, creditsUsed));
    if (changes > 0) {
      // Sets iterate in insertion order, so the first key is the oldest.
      if (this.finalizedExecutions.size >= FINALIZED_EXECUTION_CACHE_LIMIT) {
        this.finalizedExecutions.delete(this.finalizedExecutions.values().next().value);
      }
      this.finalizedExecutions.add(executionId);
    }
    return changes;
  }
  _initializeNodeNameMapping() {
    this.nodeIdSet = new Set();
    this.workflow.nodes.forEach((node) => {
      // Primary: map display-name (lowercased, spaces stripped) → node id
      this.nodeNameToId.set(node.text.toLowerCase().replace(/\s+/g, ''), node.id);
      // Track all raw node ids so the resolver can fall back to direct id lookup
      this.nodeIdSet.add(node.id);
    });
  }
  _updateNodeError(nodeId, error) {
    this.errors[nodeId] = error;
  }
  _findStartNodes() {
    const incomingEdges = new Set(this.workflow.edges.map((edge) => edge.end.id));
    return this.workflow.nodes.filter((node) => !incomingEdges.has(node.id));
  }
}

export default WorkflowEngine;

registerDefaultPort('workflow.createEngine', (wf, id, userId) => new WorkflowEngine(wf, id, userId));
