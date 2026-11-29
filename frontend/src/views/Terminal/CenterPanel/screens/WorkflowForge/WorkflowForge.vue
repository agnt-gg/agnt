<template>
  <BaseScreen
    ref="baseScreenRef"
    screenId="WorkflowForgeScreen"
    :terminalLines="terminalLines"
    :activeRightPanel="activeRightPanel"
    :leftPanelProps="panelProps"
    :panelProps="rightPanelProps"
    :class="{ 'fullscreen-panel': !!activeFullscreenPanel }"
    @panel-action="handlePanelAction"
    @screen-change="(screenName) => emit('screen-change', screenName)"
    @base-mounted="initializeScreen"
  >
    <template #default>
      <div class="workflow-terminal-container">
        <!-- <TerminalHeader 
          title="Workflow Designer" 
          subtitle="Design, create, and manage automation workflows."
        /> -->

        <div class="designer-container">
          <WorkflowDesignerComponent
            ref="workflowDesigner"
            @node-selected="handleNodeSelected"
            @edge-selected="handleEdgeSelected"
            @all-deselected="handleAllDeselected"
            @update:nodes="handleNodesUpdate"
            @update:edges="handleEdgesUpdate"
          />
        </div>
      </div>
    </template>
  </BaseScreen>
</template>

<script>
import { ref, onMounted, onUnmounted, onActivated, onDeactivated, watch, nextTick } from 'vue';
import { useRoute } from 'vue-router';
import { useStore } from 'vuex';
import { useSurfaceContribution } from '@/utils/canvas/surfaceFederation.js';
import BaseScreen from '../../BaseScreen.vue';
import WorkflowDesignerComponent from './components/WorkflowDesigner/WorkflowDesigner.vue';
import TerminalHeader from '../../../_components/TerminalHeader.vue';
import generateUUID from '@/views/_utils/generateUUID.js';
import { isAddressedToWorkflow } from '@/utils/workflowBroadcast.js';

export default {
  name: 'WorkflowForgeScreen',
  components: { BaseScreen, WorkflowDesignerComponent, TerminalHeader },
  emits: ['screen-change'],
  setup(props, { emit }) {
    const store = useStore();
    const route = useRoute();
    const baseScreenRef = ref(null);
    const workflowDesigner = ref(null);
    const terminalLines = ref([]);

    // Right panel state
    const activeRightPanel = ref(null);
    const selectedNodeContent = ref(null);
    const selectedEdgeContent = ref(null);

    // New Centralized Fullscreen State
    const activeFullscreenPanel = ref(null); // 'left' | 'editor' | null

    // Wait for route to be available before setting workflowId
    const panelProps = ref({
      selectedNodeContent: null,
      selectedEdgeContent: null,
      nodes: [],
      customTools: [],
      workflowId: null, // Will be set after route is available
      activeFullscreenPanel: null,
    });

    // Right panel props for editor
    const rightPanelProps = ref({
      selectedNodeContent: null,
      selectedEdgeContent: null,
      nodes: [],
      edges: [],
      customTools: [],
      workflowId: null,
      backendTools: null, // Tools fetched from backend (includes plugins)
      activeFullscreenPanel: null,
    });

    // Event handlers for workflow designer
    // One selection at a time. Selecting an edge while a node was selected used
    // to leave the node's editor on screen (the designer clears its own copy,
    // but this component's did not follow), so the panel showed the wrong thing.
    const handleNodeSelected = (node) => {
      selectedNodeContent.value = node;
      if (node) selectedEdgeContent.value = null;
      updatePanelProps();
    };

    const handleEdgeSelected = (edge) => {
      selectedEdgeContent.value = edge;
      if (edge) selectedNodeContent.value = null;
      updatePanelProps();
    };

    const handleAllDeselected = () => {
      selectedNodeContent.value = null;
      selectedEdgeContent.value = null;
      // The right panel has a nothing-selected state now ("This workflow"), so
      // deselection is a panel change too.
      updatePanelProps();
    };

    const handleNodesUpdate = (nodes) => {
      if (workflowDesigner.value) {
        panelProps.value.nodes = nodes;
        // The right panel's "This workflow" list reads the same array.
        rightPanelProps.value = { ...rightPanelProps.value, nodes };
      }
    };

    const handleEdgesUpdate = (edges) => {
      if (workflowDesigner.value) {
        // Update the designer's edges
        workflowDesigner.value.edges = edges;
        // DON'T call updatePanelProps - edges don't affect panel display
      }
    };

    // Track the initial workflowId to prevent it from changing during canvas interactions
    // IMMEDIATELY check for URL workflowId and set it as initial
    let initialWorkflowId = route.query.id || null;

    // Track last update to prevent duplicate calls
    let lastUpdateProps = null;
    const updatePanelProps = () => {
      nextTick(() => {
        if (workflowDesigner.value) {
          const designer = workflowDesigner.value;
          // ALWAYS check for URL workflowId FIRST - this is the source of truth
          const urlWorkflowId = route.query.id;

          let finalWorkflowId;

          // Priority 1: URL workflowId (highest priority)
          if (urlWorkflowId) {
            finalWorkflowId = urlWorkflowId;
            // Set this as the initial ID to prevent regeneration
            if (!initialWorkflowId) {
              initialWorkflowId = urlWorkflowId;
            }

            // Update the WorkflowDesigner's activeWorkflowId if it exists
            if (designer.activeWorkflowId !== finalWorkflowId) {
              designer.activeWorkflowId = finalWorkflowId;
            }

            // Also update the workflowId property if it exists
            if (designer.workflowId !== finalWorkflowId) {
              designer.workflowId = finalWorkflowId;
            }

            // Save to localStorage
            localStorage.setItem('activeWorkflow', finalWorkflowId);
          }
          // Priority 2: Existing initialWorkflowId
          else if (initialWorkflowId) {
            finalWorkflowId = initialWorkflowId;
          }
          // Priority 3: Get ID from WorkflowDesigner component
          else if (designer.activeWorkflowId) {
            finalWorkflowId = designer.activeWorkflowId;
            initialWorkflowId = finalWorkflowId;
          }
          // NO ID GENERATION - Only use URL, existing, or WorkflowDesigner ID
          else {
            finalWorkflowId = null;
          }

          // Create a hash of the current props to check for duplicates
          const currentPropsHash = JSON.stringify({
            workflowId: finalWorkflowId,
            selectedNode: selectedNodeContent.value?.id,
            selectedEdge: selectedEdgeContent.value?.id,
            activeFullscreenPanel: activeFullscreenPanel.value, // Include fullscreen state in hash
          });

          // Only update if props actually changed
          if (lastUpdateProps !== currentPropsHash) {
            lastUpdateProps = currentPropsHash;

            // Update left panel props (WorkflowForgePanel) - ALWAYS keep as chat view
            panelProps.value = {
              selectedNodeContent: null, // Always null to keep chat view
              selectedEdgeContent: null, // Always null to keep chat view
              nodes: designer.nodes || [],
              edges: designer.edges || [],
              customTools: designer.customTools || [],
              workflowId: finalWorkflowId,
              activeFullscreenPanel: activeFullscreenPanel.value,
            };

            // Update right panel props. The editor panel is ALWAYS the right
            // panel here: with a node or edge selected it is that item's
            // editor; with nothing selected it is "This workflow" (steps,
            // last runs). Setting it to null used to fall back to the Chat
            // screen's panel — Active Workflows beside a workflow canvas.
            activeRightPanel.value = 'WorkflowForgePanel';
            rightPanelProps.value = {
              selectedNodeContent: selectedNodeContent.value,
              selectedEdgeContent: selectedEdgeContent.value,
              nodes: designer.nodes || [],
              edges: designer.edges || [],
              customTools: designer.customTools || [],
              workflowId: finalWorkflowId,
              backendTools: designer.backendTools || null, // Include backend tools (plugins)
              activeFullscreenPanel: activeFullscreenPanel.value,
            };
          }
        }
      });
    };

    // Add a watcher for the workflowDesigner ref
    watch(
      () => workflowDesigner.value,
      (newVal) => {
        if (newVal) {
          console.log('Workflow designer ref updated');
          updatePanelProps();
        }
      }
    );

    // Single consolidated route.query.id watcher.
    // The second watcher (below) handles loading; this one only syncs the cached ID.
    watch(
      () => route.query.id,
      (newId, oldId) => {
        if (newId !== oldId) {
          if (newId) {
            initialWorkflowId = newId;
          } else {
            initialWorkflowId = null;
          }
          // Don't call updatePanelProps here — the loading watcher below handles it
          // after the workflow data is actually available.
        }
      },
      { immediate: true }
    );

    // Listen for node-selected events from the designer to keep selectedNodeContent in sync
    // This replaces the expensive deep watcher on the entire nodes array

    // Track if we've already initialized a conversation to prevent reinitialization
    let hasInitializedConversation = false;

    // Function to initialize conversation for a specific workflowId
    const initializeConversationForWorkflow = (workflowId) => {
      if (workflowId && !hasInitializedConversation) {
        const channelKey = `workflow:${workflowId}`;
        const existingConversation = store.getters['chatUnified/getConversation'](channelKey);
        if (!existingConversation || !existingConversation.messages || existingConversation.messages.length === 0) {
          store.dispatch('chatUnified/initializeChannel', {
            channelKey,
            welcomeMessage: {
              id: `wf-welcome-${Date.now()}`,
              role: 'assistant',
              content: "Hi! I'm Annie, your workflow assistant. Ask me anything about building workflows!",
              timestamp: Date.now(),
            },
          });
        }
        hasInitializedConversation = true;
      }
    };

    // Add watcher for workflowId to initialize conversation only once when it becomes available
    watch(
      () => panelProps.value.workflowId,
      (newWorkflowId) => {
        // Only initialize if we're not loading from URL or if there's no URL ID
        const urlWorkflowId = route.query.id;
        if (newWorkflowId && !urlWorkflowId && !hasInitializedConversation) {
          initializeConversationForWorkflow(newWorkflowId);
        }
      }
    );

    // Handle panel actions
    const handlePanelAction = (action, payload) => {
      console.log('WorkflowDesigner: Handling panel action:', action, payload);

      // If closing a panel, we don't need workflowDesigner to be ready
      if (action === 'toggle-fullscreen' && payload.isFullScreen === false) {
        activeFullscreenPanel.value = null;
        document.body.classList.remove('wf-panel-fullscreen');
        document.body.classList.remove('wf-fullscreen-left');
        document.body.classList.remove('wf-fullscreen-editor');
        document.body.classList.remove('workflow-editor-fullscreen');
        document.body.classList.remove('node-editor-expanded');
        updatePanelProps();
        return;
      }

      if (!workflowDesigner.value && action !== 'toggle-fullscreen' && action !== 'clear-chat' && action !== 'edit-workflow') return;

      switch (action) {
        case 'update:nodeContent':
          workflowDesigner.value.updateNodeContent(payload);
          break;
        case 'update:edgeContent':
          workflowDesigner.value.updateEdgeContent(payload);
          break;
        case 'toggle-fullscreen':
          // PAYLOAD is { panel: 'left' | 'editor', isFullScreen: boolean }
          const { panel, isFullScreen } = payload;
          console.log(`WorkflowDesigner: Fullscreen toggle for ${panel}: ${isFullScreen}`);

          if (isFullScreen) {
            activeFullscreenPanel.value = panel;
            document.body.classList.add('wf-panel-fullscreen');
            document.body.classList.add(`wf-fullscreen-${panel}`);

            // Remove other classes just in case
            if (panel === 'left') {
              document.body.classList.remove('wf-fullscreen-editor');
              document.body.classList.remove('node-editor-expanded');
            } else {
              document.body.classList.remove('wf-fullscreen-left');
              document.body.classList.remove('workflow-editor-fullscreen');
            }
          } else {
            activeFullscreenPanel.value = null;
            document.body.classList.remove('wf-panel-fullscreen');
            document.body.classList.remove('wf-fullscreen-left');
            document.body.classList.remove('wf-fullscreen-editor');
            document.body.classList.remove('workflow-editor-fullscreen');
            document.body.classList.remove('node-editor-expanded');
          }
          updatePanelProps();
          break;
        case 'clear-chat':
          if (panelProps.value.workflowId) {
            store.dispatch('chatUnified/clearConversation', {
              channelKey: `workflow:${panelProps.value.workflowId}`,
              welcomeMessage: {
                id: `wf-welcome-${Date.now()}`,
                role: 'assistant',
                content: "Hi! I'm Annie, your workflow assistant. Ask me anything about building workflows!",
                timestamp: Date.now(),
              },
            });
          }
          break;
        case 'edit-workflow':
          // Handle edit workflow action by navigating to the workflow editor
          emit('screen-change', 'WorkflowForgeScreen', { workflowId: payload });
          break;
        case 'select-node': {
          // "This workflow" step list → select that node on the canvas.
          const idx = (workflowDesigner.value.nodes || []).findIndex((n) => n.id === payload);
          if (idx >= 0 && typeof workflowDesigner.value.selectNode === 'function') workflowDesigner.value.selectNode(idx);
          break;
        }
        case 'navigate':
          emit('screen-change', payload);
          break;
      }
    };

    // Track if we've already attempted to load the workflow
    let hasAttemptedLoad = false;
    // Track the last successfully loaded workflow ID to detect stale state on KeepAlive reactivation
    let lastLoadedWorkflowId = null;

    // Load workflow from URL parameter
    const loadWorkflowFromUrl = async () => {
      const workflowId = route.query.id;
      if (workflowId && workflowDesigner.value && !hasAttemptedLoad) {
        hasAttemptedLoad = true;
        try {
          terminalLines.value.push(`Loading workflow ${workflowId}...`);
          console.log('Loading workflow from URL with ID:', workflowId);

          // Update the WorkflowDesigner's activeWorkflowId and workflowId before loading
          if (workflowDesigner.value.activeWorkflowId) {
            workflowDesigner.value.activeWorkflowId = workflowId;
          }
          if (workflowDesigner.value.workflowId) {
            workflowDesigner.value.workflowId = workflowId;
          }

          // Save the URL workflowId to localStorage
          localStorage.setItem('activeWorkflow', workflowId);

          // Call the loadWorkflow method from the WorkflowDesigner component
          await workflowDesigner.value.loadWorkflow(workflowId);
          lastLoadedWorkflowId = workflowId;

          // Update panel props AFTER the new workflow is loaded (not before)
          updatePanelProps();

          terminalLines.value.push(`Workflow ${workflowId} loaded successfully.`);

          // Initialize conversation for the loaded workflow
          initializeConversationForWorkflow(workflowId);
        } catch (error) {
          console.error('Error loading workflow from URL:', error);
          terminalLines.value.push(`Error loading workflow: ${error.message}`);
        }
      }
    };

    // Watch for changes in route query parameters — handles actual workflow loading
    watch(
      () => route.query.id,
      (newId) => {
        if (newId && workflowDesigner.value) {
          // Reset the flags when the workflow ID changes
          hasAttemptedLoad = false;
          hasInitializedConversation = false;
          // chatUnified loads from localStorage on demand per channel; no global reload needed
          loadWorkflowFromUrl();
        } else if (!newId && workflowDesigner.value) {
          // If there's no URL ID, ensure we have a conversation for the current workflow
          // This handles the case where we navigate from a URL workflow to a new workflow
          setTimeout(() => {
            if (panelProps.value.workflowId && !hasInitializedConversation) {
              initializeConversationForWorkflow(panelProps.value.workflowId);
            }
          }, 100);
        }
      }
    );

    // --- Initialization ---
    const initializeScreen = async () => {
      console.log('Initializing Workflow Designer Screen');
      terminalLines.value = ['Loading Workflow Designer...'];

      // Wait for the workflow designer to be ready, then load workflow if ID is present
      await nextTick();
      if (route.query.id) {
        // Reset the flag when initializing with a workflow ID
        hasAttemptedLoad = false;
        // nextTick is sufficient - the designer ref is available after the first render
        await nextTick();
        loadWorkflowFromUrl();
      }
    };

    // ── canvas chat federation ──
    // Inside a workspace window this publishes what this canvas is editing to
    // the workspace conversation, exactly as the Workflow Forge sidebar chat
    // sends it. Outside a workspace it is inert (no injected instanceId), so
    // the standalone screen is unchanged. The store slice is the same source
    // useWorkflowChatContext reads, so both chats agree on what is on screen.
    useSurfaceContribution(() => {
      const canvasState = store.getters['canvas/canvasState'];
      const id = workflowDesigner.value?.activeWorkflowId || canvasState?.id || route.query.id || null;
      const state = canvasState && canvasState.id === id
        ? canvasState
        : { id, nodes: workflowDesigner.value?.nodes || [], edges: workflowDesigner.value?.edges || [] };
      return { workflowContext: { id }, workflowState: state };
    });

    // --- Lifecycle Hooks ---
    // Listen for workflow-updated events
    const handleWorkflowUpdated = (event) => {
      if (!workflowDesigner.value || !event.detail) return;

      // This event arrives via a user-wide socket broadcast, so it can be for a
      // workflow this canvas is NOT showing (another tab, another panel, a
      // late-arriving update after navigating away). Applying it blind replaces
      // the open canvas and reassigns activeWorkflowId inside
      // handleWorkflowGenerator() — which then redirects the next save to the
      // wrong workflow. Verify the event is addressed to us before applying.
      const activeId = workflowDesigner.value.activeWorkflowId;
      if (!isAddressedToWorkflow(event.detail, activeId)) {
        console.warn(
          `[WorkflowForge] Ignoring workflow-updated for "${event.detail?.id ?? 'unknown'}" — this canvas is showing "${activeId ?? 'none'}".`
        );
        return;
      }

      // Update the workflow designer with the new workflow state
      workflowDesigner.value.handleWorkflowGenerator(event.detail);
      // DON'T call updatePanelProps - let the designer handle it
    };

    // Listen for workflow-started events from chat
    const handleWorkflowStartedFromChat = (event) => {
      console.log('WorkflowForge: Received workflow-started-from-chat event', event.detail);
      if (workflowDesigner.value && event.detail) {
        const { workflowId, status } = event.detail;

        // Update the workflow designer's status
        if (workflowDesigner.value.activeWorkflowId === workflowId) {
          // Trigger the same actions as when starting from WorkflowEngine
          workflowDesigner.value.handleWorkflowStarted();
          // Update workflow status
          workflowDesigner.value.workflowStatus = status || 'listening';
          // Start polling for status updates
          workflowDesigner.value.pollWorkflowStatus();
        }
      }
    };

    // Listen for workflow-stopped events from chat
    const handleWorkflowStoppedFromChat = (event) => {
      console.log('WorkflowForge: Received workflow-stopped-from-chat event', event.detail);
      if (workflowDesigner.value && event.detail) {
        const { workflowId } = event.detail;

        // Update the workflow designer's status
        if (workflowDesigner.value.activeWorkflowId === workflowId) {
          // Trigger the same actions as when stopping from WorkflowEngine
          workflowDesigner.value.handleWorkflowStopped();
        }
      }
    };

    // Handle specific panel fullscreen events from children that don't use emit
    const handleCustomFullscreenToggle = (event) => {
      handlePanelAction('toggle-fullscreen', event.detail);
    };

    onMounted(() => {
      console.log('WorkflowDesigner Screen Mounted');
      // chatUnified hydrates from localStorage on demand per channel; no global reload needed
      window.addEventListener('workflow-updated', handleWorkflowUpdated);
      window.addEventListener('workflow-started-from-chat', handleWorkflowStartedFromChat);
      window.addEventListener('workflow-stopped-from-chat', handleWorkflowStoppedFromChat);
      window.addEventListener('panel-fullscreen-toggle', handleCustomFullscreenToggle);
    });

    // KeepAlive reactivation — clear stale canvas when returning with a different workflow ID
    onActivated(() => {
      const currentUrlId = route.query.id;
      if (currentUrlId && currentUrlId !== lastLoadedWorkflowId && workflowDesigner.value) {
        // Different workflow requested — clear old nodes immediately so they don't flash
        workflowDesigner.value.nodes = [];
        workflowDesigner.value.edges = [];
        // Reset load flag so the watcher/initializeScreen will fetch the new workflow
        hasAttemptedLoad = false;
        hasInitializedConversation = false;
      } else if (!currentUrlId && workflowDesigner.value) {
        // Navigated to blank workflow forge — fully reset designer state.
        // WorkflowDesigner is kept alive, so its onMounted "new workflow" branch
        // does not re-run. We must reset activeWorkflowId/status/polling/localStorage
        // here, otherwise the previous workflow's id and running status leak into
        // the new canvas (causing "already running" UI and save-time overwrites).
        const designer = workflowDesigner.value;
        if (typeof designer.stopPolling === 'function') {
          designer.stopPolling();
        }
        designer.nodes = [];
        designer.edges = [];
        designer.workflowName = 'My Workflow';
        designer.workflowStatus = null;
        designer.nodeOutputs = {};
        designer.nodeErrors = {};

        const newId = generateUUID();
        designer.activeWorkflowId = newId;
        designer.workflowId = newId;
        localStorage.removeItem('canvasState');
        localStorage.setItem('activeWorkflow', newId);

        // CRITICAL: also reset the closure-captured initialWorkflowId, otherwise
        // updatePanelProps Priority 2 will hand the chat panel the OLD workflow id
        // (causing chat saves to overwrite the previously-loaded workflow). Point
        // it at the freshly-generated id so the chat channel re-keys cleanly.
        initialWorkflowId = newId;
        lastLoadedWorkflowId = null;
        lastUpdateProps = null;
        hasAttemptedLoad = false;
        hasInitializedConversation = false;

        // Force the panel props to re-publish with the new id.
        updatePanelProps();
      }
    });

    // KeepAlive deactivation — clean up fullscreen state
    onDeactivated(() => {
      activeFullscreenPanel.value = null;
      document.body.classList.remove('wf-panel-fullscreen');
      document.body.classList.remove('wf-fullscreen-left');
      document.body.classList.remove('wf-fullscreen-editor');
      document.body.classList.remove('workflow-editor-fullscreen');
      document.body.classList.remove('node-editor-expanded');
    });

    onUnmounted(() => {
      console.log('WorkflowDesigner Screen Unmounted');
      window.removeEventListener('workflow-updated', handleWorkflowUpdated);
      window.removeEventListener('workflow-started-from-chat', handleWorkflowStartedFromChat);
      window.removeEventListener('workflow-stopped-from-chat', handleWorkflowStoppedFromChat);
      window.removeEventListener('panel-fullscreen-toggle', handleCustomFullscreenToggle);
      // Clean up all possible fullscreen classes
      document.body.classList.remove('workflow-panel-fullscreen');
      document.body.classList.remove('workflow-editor-fullscreen');
      document.body.classList.remove('node-editor-expanded');
    });

    // Add isFullScreenPanel to the component state
    const isFullScreenPanel = ref(false);

    return {
      baseScreenRef,
      workflowDesigner,
      initializeScreen,
      terminalLines,
      activeRightPanel,
      panelProps,
      rightPanelProps,
      handlePanelAction,
      handleNodeSelected,
      handleEdgeSelected,
      handleAllDeselected,
      handleNodesUpdate,
      handleEdgesUpdate,
      emit,
      activeFullscreenPanel,
    };
  },
};
</script>

<style scoped>
/* Enhance fullscreen panel CSS */
:deep(.fullscreen-panel .controls-panel) {
  position: fixed !important; /* Use !important to override any other styles */
  top: 0 !important;
  left: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  z-index: 1000 !important; /* Very high z-index to ensure it's above everything */
  background-color: rgba(11, 11, 48, 0.97) !important;
  padding: 24px !important;
  overflow: auto !important;
  border: none !important;
}

.workflow-terminal-container {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
}

.designer-container {
  flex: 1;
  position: relative;
  width: 100%;
  height: calc(100% - 60px);
  /* border: 1px solid rgba(18, 224, 255, 0.1);
  border-radius: 4px; */
  overflow: hidden;
  /* background: rgb(11 12 41); */
  /* margin-top: 16px; */
}

/* Keeping these for potential reuse in other components */
.text-bright-green {
  color: var(--text-green);
  text-shadow: 0 0 5px rgba(var(--green-rgb), 0.4);
}

.font-bold {
  font-weight: bold;
}

.text-xl {
  font-size: 1.25rem;
}

.terminal-line {
  line-height: 1.3;
  margin: 0;
  margin-bottom: 4px;
}
</style>

<style>
/* --- GROUND-UP FULLSCREEN REWRITE --- */

/* Unified visibility controller */
/* Use opacity instead of display:none to allow semi-transparent background effect */
body.wf-panel-fullscreen .main-panel,
body.wf-panel-fullscreen .resize-handle,
body.wf-panel-fullscreen .header-bar,
body.wf-panel-fullscreen .designer-container,
body.wf-panel-fullscreen #sidebar-wrapper {
  opacity: 0.15;
  pointer-events: none;
  filter: blur(4px);
  transition: all 0.3s ease;
}

/* When left panel is fullscreen, hide the editor panel */
body.wf-fullscreen-left #editor-panel,
body.wf-fullscreen-left .right-panel-component {
  display: none !important;
}

/* When editor panel is fullscreen, hide the left panel */
body.wf-fullscreen-editor .left-panel,
body.wf-fullscreen-editor .left-panel-component {
  display: none !important;
}

/* High Z-index for the active fullscreen panel container */
/* This ensures the side panels (left/right) containing our components are on top */
body.wf-panel-fullscreen .left-panel-component,
body.wf-panel-fullscreen .right-panel-component {
  position: fixed !important;
  top: 8px !important;
  left: 8px !important;
  width: calc(100vw - 16px) !important;
  height: calc(100vh - 16px) !important;
  z-index: 99999 !important;
  background: var(--color-popup) !important;
  border-radius: 16px !important;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5) !important;
  border: 1px solid var(--terminal-border-color) !important;
}

/* Specific overrides to ensure the active panel is shown and others hidden */
body.wf-fullscreen-left .left-panel-component {
  display: flex !important;
}
body.wf-fullscreen-editor .right-panel-component {
  display: flex !important;
}

/* Ensure controls panel doesn't interfere with fixed layout */
body.wf-panel-fullscreen .controls-panel {
  z-index: 9999 !important;
  border: none !important;
}

/* --- Existing Styles Cleanup --- */
body[data-page='terminal-workflow-forge'] .node-based-tool {
  height: 100% !important;
  width: 100% !important;
  border: none !important;
  background: transparent !important;
}

body[data-page='terminal-workflow-forge'] .designer-container :deep(.canvas-state-controls) {
  top: 16px;
  right: 16px;
}

body[data-page='terminal-workflow-forge'] .canvas-state-controls {
  position: absolute;
  top: 16px;
  right: 16px;
}

body[data-page='terminal-workflow-forge'] #sidebar-wrapper {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  padding-right: 16px;
  width: 304px;
}

body[data-page='terminal-workflow-forge'] #sidebar-wrapper.closed {
  width: 64px;
}

body[data-page='terminal-workflow-forge'] #sidebar.closed .close-sidebar-button {
  top: -3px;
  right: -24px;
  transform: rotate(180deg);
  color: var(--text-green);
}

body[data-page='terminal-workflow-forge'] #sidebar .close-sidebar-button {
  color: var(--text-green);
}

body[data-page='terminal-workflow-forge'] #sidebar {
  position: absolute;
  top: 16px;
  left: 16px;
  height: 100%;
  scrollbar-width: none;
}

body[data-page='terminal-workflow-forge'] .inner-sidebar {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  scrollbar-width: none;
}

body[data-page='terminal-workflow-forge'] .node-based-tool {
  border-radius: 0;
}

body[data-page='terminal-workflow-forge'] .designer-container {
  border-radius: 8px 0 0 8px;
}

body[data-page='terminal-workflow-forge'] .close-sidebar-button {
  right: -16px;
}

body.wf-panel-fullscreen {
  overflow: hidden !important;
}
</style>
