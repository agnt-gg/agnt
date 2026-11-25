/**
 * GET /api/tools/orchestrator-tools: the tool list, and each tool's input
 * schema when the caller asks for it with ?include=parameters.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';

vi.mock('./Middleware.js', () => ({
  authenticateToken: (req, res, next) => {
    req.user = { id: 'tools-list-user', userId: 'tools-list-user', isAuthenticated: true };
    next();
  },
}));
vi.mock('../services/orchestrator/tools.js', () => ({
  executeTool: vi.fn(),
  getAvailableToolSchemas: vi.fn(async () => [
    { type: 'function', function: { name: 'web_search', description: 'Search the web', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
    { type: 'function', function: { name: 'gmail_api', description: 'Use Gmail' } },
  ]),
}));
vi.mock('../services/orchestrator/toolRegistry.js', () => ({
  default: { ensureInitialized: async () => {}, getAllPluginTools: () => [{ type: 'gmail-api', pluginName: 'gmail-plugin' }] },
}));
vi.mock('../tools/ToolRegistry.js', () => ({ default: {} }));
vi.mock('../plugins/PluginManager.js', () => ({ default: {} }));
vi.mock('../plugins/PluginAccountStore.js', () => ({ default: {} }));
vi.mock('../models/CustomToolModel.js', () => ({ default: {} }));
vi.mock('../services/hostedPlanLimits.js', () => ({ applyPlanLocks: vi.fn((tools) => tools) }));

import { getAvailableToolSchemas } from '../services/orchestrator/tools.js';
import toolsRouter from './ToolsRoutes.js';

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use('/api/tools', toolsRouter);
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/tools/orchestrator-tools`;
}, 60_000);

afterAll(() => new Promise((resolve) => server.close(resolve)));

const list = async (query = '') => (await (await fetch(base + query)).json()).tools;

describe('GET /api/tools/orchestrator-tools', () => {
  it('lists tools without their schemas by default', async () => {
    const tools = await list();
    expect(tools.map((tool) => tool.id)).toEqual(['web_search', 'gmail_api']);
    expect(tools.every((tool) => !('parameters' in tool))).toBe(true);
    expect(getAvailableToolSchemas).toHaveBeenCalledWith({ userId: 'tools-list-user' });
  });

  it('adds each tool\'s input schema with ?include=parameters', async () => {
    const [webSearch, gmail] = await list('?include=parameters');
    expect(webSearch.parameters).toEqual({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] });
    expect(gmail.parameters).toEqual({ type: 'object', properties: {} });
    expect(gmail).toMatchObject({ is_plugin: true, plugin_name: 'gmail-plugin', category: 'Plugins' });
  });

  it('accepts parameters among other include values', async () => {
    const [webSearch] = await list('?include=icons,%20parameters');
    expect(webSearch.parameters).toBeDefined();
  });
});
