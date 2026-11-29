/**
 * Register all built-in widgets.
 * Import this file once at app startup to populate the widget registry.
 * Screen components are lazy-loaded — only fetched when a widget is rendered.
 */

import { lazyComponent } from '@/utils/chunkRecovery.js';
import { registerWidget } from '../widgetRegistry.js';
import { setDefaultCustomWidgetRenderer } from '@/utils/canvas/widgetRegistry.js';
import CustomWidgetRenderer from '@/components/widgets/CustomWidgetRenderer.vue';

export function registerAllWidgets() {
  setDefaultCustomWidgetRenderer(CustomWidgetRenderer);
  // ── Dashboard cards (small composable widgets, lazy-loaded) ──
  registerWidget('goals-map', {
    name: 'Goals Map',
    icon: 'fas fa-bullseye',
    category: 'dashboard',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Dashboard/components/GoalsMap.vue')),
    defaultSize: { cols: 4, rows: 4 },
    minSize: { cols: 2, rows: 2 },
    description: 'Goal progress overview',
  });

  registerWidget('agents-swarm', {
    name: 'Agents Swarm',
    icon: 'fas fa-robot',
    category: 'dashboard',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Dashboard/components/AgentsSwarm.vue')),
    defaultSize: { cols: 4, rows: 4 },
    minSize: { cols: 2, rows: 2 },
    description: 'Agent status display',
  });

  registerWidget('runs-queue', {
    name: 'Runs Queue',
    icon: 'fas fa-play-circle',
    category: 'dashboard',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Dashboard/components/RunsQueue.vue')),
    defaultSize: { cols: 4, rows: 4 },
    minSize: { cols: 2, rows: 2 },
    description: 'Execution queue stats',
  });

  // ── Full screen widgets (lazy-loaded, only fetched when widget is rendered) ──
  registerWidget('chat', {
    name: 'Chat',
    icon: 'fas fa-comments',
    category: 'home',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Chat/Chat.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'AI chat interface',
    isScreenWidget: true,
  });

  registerWidget('workspace-chat', {
    name: 'Chat',
    icon: 'fas fa-comments',
    category: 'home',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Workspace/WorkspaceChatWidget.vue')),
    defaultSize: { cols: 4, rows: 8 },
    minSize: { cols: 3, rows: 4 },
    description: 'Workspace conversation',
    isScreenWidget: true,
  });

  registerWidget('dashboard', {
    name: 'Dashboard',
    icon: 'fas fa-tachometer-alt',
    category: 'home',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Dashboard/Dashboard.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 6, rows: 4 },
    description: 'Overview dashboard',
    isScreenWidget: true,
  });

  registerWidget('agents', {
    name: 'Agents',
    icon: 'fas fa-robot',
    category: 'assets',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Agents/Agents.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Agent management',
    isScreenWidget: true,
  });

  registerWidget('tools', {
    name: 'Tools',
    icon: 'fas fa-wrench',
    category: 'assets',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Tools/Tools.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Tool management',
    isScreenWidget: true,
  });

  registerWidget('workflows', {
    name: 'Workflows',
    icon: 'fas fa-project-diagram',
    category: 'assets',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Workflows/Workflows.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Workflow management',
    isScreenWidget: true,
  });

  registerWidget('goals', {
    name: 'Goals',
    icon: 'fas fa-bullseye',
    category: 'home',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Goals/Goals.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Goal tracking & management',
    isScreenWidget: true,
  });

  registerWidget('traces', {
    name: 'Runs',
    icon: 'fas fa-play-circle',
    category: 'home',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Traces/Traces.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Execution trace history',
    isScreenWidget: true,
  });

  registerWidget('artifacts', {
    name: 'Artifacts',
    icon: 'fas fa-cube',
    category: 'home',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Artifacts/Artifacts.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Artifact browser and preview',
    isScreenWidget: true,
    contributes: { state: ['codeContext'], events: ['file_written'] },
  });

  registerWidget('memory', {
    name: 'Memory',
    icon: 'fas fa-brain',
    category: 'home',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Memory/Memory.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Agent memory browser',
    isScreenWidget: true,
  });

  registerWidget('settings', {
    name: 'Settings',
    icon: 'fas fa-cog',
    category: 'system',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Settings/Settings.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 6, rows: 4 },
    description: 'Application settings',
    isScreenWidget: true,
  });

  registerWidget('connectors', {
    name: 'Connectors',
    icon: 'fas fa-key',
    category: 'system',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Connectors/Connectors.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'API keys & connectors',
    isScreenWidget: true,
  });

  registerWidget('marketplace', {
    name: 'Marketplace',
    icon: 'fas fa-store',
    category: 'system',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Marketplace/Marketplace.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Plugin marketplace',
    isScreenWidget: true,
  });

  registerWidget('workflow-forge', {
    name: 'Workflow Forge',
    icon: 'fas fa-hammer',
    category: 'forge',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/WorkflowForge/WorkflowForge.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 6, rows: 4 },
    description: 'Build workflows visually',
    isScreenWidget: true,
    // No `events`: workflow updates arrive by socket and are addressed by
    // workflow id, not by window. See surfaceFederation's PREFIX_ROUTES note.
    contributes: { state: ['workflowContext', 'workflowState'], events: [] },
  });

  registerWidget('tool-forge', {
    name: 'Tool Forge',
    icon: 'fas fa-tools',
    category: 'forge',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/ToolForge/ToolForge.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 6, rows: 4 },
    description: 'Create custom tools',
    isScreenWidget: true,
    contributes: {
      state: ['toolContext', 'toolState'],
      events: ['tool-field-updated', 'tool-custom-field-added', 'tool-fields-cleared'],
    },
  });

  // Agent Forge is gone: new agents are a modal on the Agents screen. The id
  // stays registered so a saved workspace that placed it still renders.
  registerWidget('agent-forge', {
    name: 'Agents',
    icon: 'fas fa-robot',
    category: 'assets',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/Agents/Agents.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 4, rows: 3 },
    description: 'Agent management',
    isScreenWidget: true,
  });

  registerWidget('widget-manager', {
    name: 'Widget Manager',
    icon: 'fas fa-puzzle-piece',
    category: 'forge',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/WidgetManager/WidgetManager.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 6, rows: 4 },
    description: 'Manage custom widgets',
    isScreenWidget: true,
  });

  // A real Chromium surface rendered inside AGNT, which an agent drives over
  // CDP. NOT a screen widget: it has no standalone route and exists only on the
  // canvas, because a browser you cannot put next to your work is just a
  // browser. Sized generously by default — a cramped viewport makes the agent's
  // screenshots harder for it to read, not just harder for you to watch.
  registerWidget('browser', {
    name: 'Browser',
    icon: 'fas fa-globe',
    category: 'home',
    component: lazyComponent(() => import('./BrowserAgentWidget.vue')),
    defaultSize: { cols: 8, rows: 8 },
    minSize: { cols: 4, rows: 4 },
    description: 'A live browser your agents can drive',
  });

  registerWidget('widget-forge', {
    name: 'Widget Forge',
    icon: 'fas fa-magic',
    category: 'forge',
    component: lazyComponent(() => import('@/views/Terminal/CenterPanel/screens/WidgetForge/WidgetForge.vue')),
    defaultSize: { cols: 12, rows: 8 },
    minSize: { cols: 6, rows: 4 },
    description: 'Create custom widgets',
    isScreenWidget: true,
    contributes: {
      state: ['widgetContext', 'widgetState'],
      events: [
        'widget-field-updated', 'widget-autosaved', 'widget-saved',
        'widget-loaded', 'widget-stream-done', 'widget-fields-cleared',
      ],
    },
  });
}
