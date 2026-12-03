import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive, defineComponent } from 'vue';
import { apiFetch } from '@/utils/apiFetch.js';
import { teamRequest } from '@/utils/teamClient.js';
import AppsSection from '@/views/Terminal/CenterPanel/screens/Connectors/components/AppsSection.vue';
import OneApps from '@/views/One/apps/OneApps.vue';
import FocusedConnectors from './FocusedConnectors.vue';
import FocusedConnection from './FocusedConnection.vue';
import { __license as license } from '@/composables/useLicense';
import providerAuthService from '@/services/providerAuthService.js';
import AddConnectionModal from '@/views/One/apps/AddConnectionModal.vue';
import signInSource from './useAppSignIn.js?raw';

const dispatch = vi.fn(() => Promise.resolve());
const state = reactive({
  appAuth: { allProviders: [], connectionHealth: null },
  apps: { installedAt: 1 },
  mcpServers: { servers: [] },
  webhooks: { webhooks: [] },
  emailListeners: { emailListeners: [] },
});
const getters = reactive({
  'appAuth/connectedApps': [], 'apps/installed': [], 'apps/available': [],
  'widgetDefinitions/allDefinitions': [], 'skills/allSkills': [], 'userAuth/userPseudonym': 'Nathan Wilbanks',
});
const team = reactive({ team: null, members: [] });

vi.mock('vuex', () => ({ useStore: () => ({ dispatch, state, getters }), mapState: () => ({}), mapGetters: () => ({}), mapActions: () => ({}) }));
vi.mock('@/utils/apiFetch.js', () => ({ apiFetch: vi.fn() }));
vi.mock('@/utils/teamClient.js', () => ({ teamRequest: vi.fn() }));
vi.mock('@/services/providerAuthService.js', () => ({
  default: { getCapabilities: vi.fn(), startOAuth: vi.fn(), exchangeOAuth: vi.fn(), pollOAuthStatus: vi.fn(), completeRemoteOAuthCallback: vi.fn() },
}));
vi.mock('@/views/One/team/useTeam.js', () => ({ useTeam: () => ({ state: team }) }));
// Reactive, like the store-backed licence, so a test can let it arrive after the page mounts.
vi.mock('@/composables/useLicense', async () => {
  const { reactive: makeReactive, computed } = await vi.importActual('vue');
  const state = makeReactive({ mail: true, hooks: true });
  return { __license: state, useLicense: () => ({ hasMail: computed(() => state.mail), hasHostedWebhooks: computed(() => state.hooks) }) };
});
vi.mock('@/components/UpgradeModal.vue', () => ({
  default: { name: 'UpgradeModal', props: { open: Boolean, reason: String }, template: '<div v-if="open" class="upgrade-stub">{{ reason }}</div>' },
}));
// The two editors are Studio's own screens, embedded; their specs cover them.
vi.mock('@/views/Terminal/CenterPanel/screens/Connectors/Connectors.vue', () => ({
  __esModule: true,
  default: { name: 'IntegrationsStub', props: { embedded: Boolean }, template: '<div class="integrations-stub">{{ embedded ? "embedded" : "" }}</div>' },
}));
vi.mock('@/views/Terminal/CenterPanel/screens/Connectors/components/McpServers.vue', () => ({
  default: { name: 'McpServersStub', props: { compact: Boolean }, template: '<div class="mcp-stub">{{ compact ? "compact" : "" }}</div>' },
}));

const confirm = vi.fn();
const modalStub = defineComponent({ setup(_, { expose }) { expose({ showModal: confirm }); return () => null; } });
const nav = { go: vi.fn(), ask: vi.fn(), studio: vi.fn(), toast: vi.fn(), confirm: vi.fn(), prompt: vi.fn() };
// The OAuth consent popup: stays open until a test closes it.
let popup;
const closePopup = async () => { popup.closed = true; await new Promise((r) => setTimeout(r, 600)); await flushPromises(); };
const tool = (type, authProvider) => ({ type, schema: { title: type, ...(authProvider ? { authProvider } : {}) } });
const gmail = { name: 'gmail-plugin', displayName: 'Gmail', version: '1.1.0', category: 'productivity', tools: [tool('gmail-api', 'google')] };
const notion = { name: 'notion-plugin', displayName: 'Notion', version: '1.0.0', tools: [tool('notion-api', 'notion')] };
const pack = {
  name: 'research', displayName: 'Research', category: 'research',
  agents: [{ slug: 'researcher' }], tools: [tool('research-search')], widgets: [{ slug: 'board' }],
  skills: [{ slug: 'source-check' }], workflows: [{ slug: 'digest' }],
};

let wrapper;
function mountPage(item = null, tab = '') {
  wrapper = mount(FocusedConnectors, {
    props: { item, tab },
    global: {
      provide: { focusedNav: nav },
      stubs: { SvgIcon: true, SimpleModal: modalStub, FocusedConnectorLogo: true, teleport: true },
      directives: { tooltip: () => {} },
    },
  });
  // The route-prop contract OneShell keeps, without a browser.
  nav.go.mockImplementation((location) => (location.page === 'connectors' ? wrapper.setProps({ item: location.item || null, tab: location.tab || '' }) : undefined));
  return wrapper;
}
const apps = () => wrapper.findComponent(OneApps);
// The page hides with v-show. jsdom caches computed style, so isVisible() read while hidden stays
// false after it is shown again; the inline display v-show sets is the truth.
const appsShown = () => apps().element.style.display !== 'none';
const row = (id) => wrapper.find(`[data-row="${id}"]`);
const heading = () => wrapper.find('.za-main h1').text();
const detail = () => wrapper.find('.ap-detail');
async function openMenu(id) {
  await row(id).find('.kebab .icon-btn').trigger('click');
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  confirm.mockResolvedValue(true);
  nav.confirm.mockResolvedValue(true);
  popup = { closed: false };
  vi.spyOn(window, 'open').mockImplementation(() => popup);
  state.appAuth.allProviders = [
    { id: 'google', name: 'Google', connection_type: 'oauth', is_global: '1' },
    { id: 'notion', name: 'Notion', connection_type: 'apikey', is_global: '1' },
    { id: 'github', name: 'GitHub', connection_type: 'oauth', is_global: '1' },
  ];
  state.appAuth.connectionHealth = { providers: [] };
  state.mcpServers.servers = [];
  state.webhooks.webhooks = [];
  state.emailListeners.emailListeners = [];
  getters['appAuth/connectedApps'] = [];
  getters['apps/installed'] = [];
  getters['apps/available'] = [gmail, pack, { name: 'calculator', tools: [] }];
  getters['widgetDefinitions/allDefinitions'] = [];
  team.team = null;
  team.members = [];
  license.mail = true;
  license.hooks = true;
  apiFetch.mockImplementation(async (url, options = {}) => ({
    ok: true,
    json: async () => (options.method === 'DELETE' ? { success: true }
      : url.includes('/inspect/') ? { success: true, valid: true, integrityState: 'verified', detected: {}, trustTier: 'community' }
        : { success: true, assets: [] }),
  }));
  dispatch.mockImplementation(async (action, payload) => {
    if (action === 'appAuth/requestOAuthUrl') return `https://idp.test/consent/${payload}`;
    if (action === 'appAuth/checkConnectionHealth') return state.appAuth.connectionHealth;
    if (action === 'appAuth/createProvider') {
      state.appAuth.allProviders.push({ id: payload.id, name: payload.name, connection_type: 'apikey', is_global: '0', created_by: 'me' });
      return { success: true };
    }
    if (action === 'mcpServers/testConnection') return { success: true, connected: true, message: 'Connection successful (3 tools, 12ms)', toolCount: 3 };
    if (action === 'mcpServers/deleteServer') return { success: true };
    if (action === 'webhooks/deleteWebhook') return { success: true };
    if (action === 'marketplace/installPlugin') getters['apps/installed'].push({ ...getters['apps/available'].find((p) => p.name === payload.pluginName) });
    return undefined;
  });
});
afterEach(() => { wrapper?.unmount(); vi.restoreAllMocks(); });

describe('Apps page: App connections', () => {
  it('opens on App connections with the four sections; old Accounts & keys links land there too', async () => {
    getters['apps/installed'] = [gmail];
    getters['appAuth/connectedApps'] = ['google'];
    mountPage(); await flushPromises();
    expect(wrapper.findAll('.sub-item').map((b) => b.attributes('data-page'))).toEqual(['connections', 'plugins', 'mcp', 'triggers']);
    expect(heading()).toBe('Connections');
    expect(row('google').text()).toContain('Google');
    expect(row('google').text()).toContain('Connected');
    wrapper.unmount();
    mountPage(null, 'vault'); await flushPromises();
    expect(heading()).toBe('Connections');
  });

  it('each section has its own route, and the page follows it', async () => {
    mountPage(); await flushPromises();
    await wrapper.find('[data-page="plugins"]').trigger('click'); await flushPromises();
    expect(nav.go).toHaveBeenLastCalledWith({ page: 'connectors', tab: 'plugins' });
    expect(heading()).toBe('Plugins');
    await wrapper.find('[data-page="connections"]').trigger('click'); await flushPromises();
    expect(nav.go).toHaveBeenLastCalledWith({ page: 'connectors' });
    expect(heading()).toBe('Connections');
  });

  it('Connect starts the sign-in right in the row: no second page', async () => {
    getters['apps/installed'] = [gmail];
    mountPage(); await flushPromises();
    expect(row('google').text()).toContain('Not connected');
    await row('google').find('[data-action="signin"]').trigger('click'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('appAuth/requestOAuthUrl', 'google');
    expect(window.open).toHaveBeenCalledWith('https://idp.test/consent/google', 'oauth_google', expect.any(String));
    expect(row('google').text()).toContain('Signing in…');
    expect(nav.go).not.toHaveBeenCalled();
    await closePopup();
    expect(dispatch.mock.calls.filter(([a]) => a === 'appAuth/refreshAfterConnect')).toHaveLength(1);
    expect(row('google').text()).not.toContain('Signing in…');
  });

  it('an API-key sign-in asks for the key in one dialog', async () => {
    getters['apps/installed'] = [notion];
    nav.prompt.mockResolvedValue('  test-key  ');
    mountPage(); await flushPromises();
    await row('notion').find('[data-action="signin"]').trigger('click'); await flushPromises();
    expect(nav.prompt).toHaveBeenCalledWith(expect.objectContaining({ title: 'Connect Notion', secret: true }));
    expect(dispatch).toHaveBeenCalledWith('appAuth/saveApiKey', { providerId: 'notion', apiKey: 'test-key' });
    expect(nav.toast).toHaveBeenCalledWith('Notion connected.');
  });

  it('a row opens its details; Disconnect there confirms, then disconnects in place', async () => {
    getters['apps/installed'] = [gmail];
    getters['appAuth/connectedApps'] = ['google'];
    mountPage(); await flushPromises();
    await row('google').find('.name-text').trigger('click'); await flushPromises();
    const drawer = wrapper.find('[data-testid="apps-drawer"]');
    expect(drawer.text()).toContain('Gmail');
    await drawer.find('[data-action="disconnect"]').trigger('click'); await flushPromises();
    expect(nav.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Disconnect Google?', danger: true }));
    expect(dispatch).toHaveBeenCalledWith('appAuth/disconnectApp', 'google');
  });

  it.each([
    ['claude-code', ['appAuth/disconnectClaudeCode']],
    ['openai-codex', ['appAuth/logoutCodex']],
    ['deepseek', ['appAuth/disconnectApp', 'deepseek']],
  ])('Disconnect on the AI model %s, in its row menu, confirms and disconnects it in place', async (id, expected) => {
    getters['appAuth/connectedApps'] = ['claude-code', 'openai-codex', 'deepseek'];
    mountPage(); await flushPromises();
    await openMenu(id);
    await row(id).find('[data-action="disconnect"]').trigger('click'); await flushPromises();
    expect(nav.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/^Disconnect /), danger: true }));
    expect(dispatch).toHaveBeenCalledWith(...expected);
    expect(nav.go).not.toHaveBeenCalledWith({ page: 'settings' });
  });

  it('Disconnect on an AI model, in its details, disconnects it too', async () => {
    getters['appAuth/connectedApps'] = ['deepseek'];
    mountPage(); await flushPromises();
    await row('deepseek').find('.name-text').trigger('click'); await flushPromises();
    await wrapper.find('[data-testid="apps-drawer"] [data-action="disconnect"]').trigger('click'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('appAuth/disconnectApp', 'deepseek');
    expect(nav.go).not.toHaveBeenCalledWith({ page: 'settings' });
  });

  describe('AI models connect and reconnect on the page they are on', () => {
    // The catalogue as the store builds it: local providers are injected with localOnly.
    const MODEL_PROVIDERS = [
      { id: 'deepseek', name: 'DeepSeek', connection_type: 'apikey', is_global: '1' },
      { id: 'claude-code', name: 'Claude Code', connectionType: 'oauth', localOnly: true },
      { id: 'openai-codex', name: 'OpenAI Codex', connectionType: 'oauth', localOnly: true },
      { id: 'antigravity', name: 'Antigravity', connectionType: 'oauth', localOnly: true },
    ];
    const MODEL_IDS = MODEL_PROVIDERS.map((p) => p.id);
    const withDispatch = (extra) => {
      const base = dispatch.getMockImplementation();
      dispatch.mockImplementation(async (action, payload) => (action in extra ? extra[action](payload) : base(action, payload)));
    };
    const stayedHere = () => {
      expect(nav.go).not.toHaveBeenCalled();
      expect(nav.studio).not.toHaveBeenCalled();
    };
    beforeEach(() => {
      state.appAuth.allProviders.push(...MODEL_PROVIDERS);
      getters['appAuth/connectedApps'] = [...MODEL_IDS];
      // Every one of them is failing its health check: each row offers Reconnect.
      state.appAuth.connectionHealth = { providers: MODEL_IDS.map((provider) => ({ provider, status: 'error', error: 'token expired' })) };
    });
    const reconnect = async (id) => {
      mountPage(); await flushPromises();
      const button = row(id).find('[data-action="signin"]');
      expect(button.text()).toBe('Reconnect');
      await button.trigger('click'); await flushPromises();
    };

    it('an API-key model asks for the new key in one dialog', async () => {
      nav.prompt.mockResolvedValue('sk-new');
      await reconnect('deepseek');
      expect(nav.prompt).toHaveBeenCalledWith(expect.objectContaining({ title: 'Connect DeepSeek', secret: true }));
      expect(dispatch).toHaveBeenCalledWith('appAuth/saveApiKey', { providerId: 'deepseek', apiKey: 'sk-new' });
      expect(nav.toast).toHaveBeenCalledWith('DeepSeek connected.');
      stayedHere();
    });

    it('Claude Code opens its sign-in page and takes the code in a dialog', async () => {
      providerAuthService.getCapabilities.mockResolvedValue({ capabilities: ['status', 'connect-token', 'oauth-pkce'] });
      providerAuthService.startOAuth.mockResolvedValue({ authUrl: 'https://claude.test/authorize', sessionId: 's1' });
      providerAuthService.exchangeOAuth.mockResolvedValue({ success: true });
      nav.prompt.mockResolvedValue('  code#state  ');
      await reconnect('claude-code');
      expect(window.open).toHaveBeenCalledWith('https://claude.test/authorize', '_blank', 'noopener');
      expect(nav.prompt).toHaveBeenCalledWith(expect.objectContaining({ title: 'Sign in to Claude Code', confirmText: 'Connect' }));
      expect(providerAuthService.exchangeOAuth).toHaveBeenCalledWith('claude-code', { sessionId: 's1', codeState: 'code#state' });
      expect(dispatch).not.toHaveBeenCalledWith('appAuth/requestOAuthUrl', expect.anything());
      expect(nav.toast).toHaveBeenCalledWith('Claude Code connected.');
      stayedHere();
    });

    it('Codex shows its one-time code in a dialog and finishes when the person is done', async () => {
      providerAuthService.getCapabilities.mockResolvedValue({ capabilities: ['status', 'disconnect', 'device-auth', 'refresh'] });
      withDispatch({
        'appAuth/startProviderDeviceAuth': () => ({ success: true, sessionId: 'd1', deviceUrl: 'https://auth.openai.com/codex/device', deviceCode: 'ABCD-1234' }),
        'appAuth/pollProviderDeviceAuth': () => ({ state: 'success' }),
      });
      await reconnect('openai-codex');
      expect(window.open).toHaveBeenCalledWith('https://auth.openai.com/codex/device', '_blank', 'noopener');
      expect(nav.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Sign in to OpenAI Codex', message: expect.stringContaining('ABCD-1234'), confirmText: 'Done' }));
      expect(dispatch).toHaveBeenCalledWith('appAuth/pollProviderDeviceAuth', { providerId: 'openai-codex', sessionId: 'd1' });
      expect(nav.toast).toHaveBeenCalledWith('OpenAI Codex connected.');
      stayedHere();
    });

    it('Antigravity opens its sign-in page and waits for it to report back', async () => {
      providerAuthService.getCapabilities.mockResolvedValue({ capabilities: ['status', 'disconnect', 'refresh', 'oauth-loopback'] });
      providerAuthService.startOAuth.mockResolvedValue({ authUrl: 'https://accounts.google.test/o', sessionId: 'g1' });
      providerAuthService.pollOAuthStatus.mockResolvedValue({ status: 'success' });
      await reconnect('antigravity');
      expect(window.open).toHaveBeenCalledWith('https://accounts.google.test/o', '_blank', 'noopener');
      expect(providerAuthService.pollOAuthStatus).toHaveBeenCalledWith('antigravity', 'g1');
      expect(nav.toast).toHaveBeenCalledWith('Antigravity connected.');
      stayedHere();
    });

    it('a failed sign-in says why, on the same page', async () => {
      providerAuthService.getCapabilities.mockResolvedValue({ capabilities: ['oauth-pkce'] });
      providerAuthService.startOAuth.mockResolvedValue({ authUrl: 'https://claude.test/authorize', sessionId: 's1' });
      providerAuthService.exchangeOAuth.mockResolvedValue({ success: false, error: 'The code expired.' });
      nav.prompt.mockResolvedValue('stale');
      await reconnect('claude-code');
      expect(nav.toast).toHaveBeenCalledWith('Couldn’t connect Claude Code. The code expired.');
      stayedHere();
    });

    it('cancelling the code dialog changes nothing', async () => {
      providerAuthService.getCapabilities.mockResolvedValue({ capabilities: ['oauth-pkce'] });
      providerAuthService.startOAuth.mockResolvedValue({ authUrl: 'https://claude.test/authorize', sessionId: 's1' });
      nav.prompt.mockResolvedValue(null);
      await reconnect('claude-code');
      expect(providerAuthService.exchangeOAuth).not.toHaveBeenCalled();
      expect(nav.toast).not.toHaveBeenCalled();
      stayedHere();
    });

    it('Reconnect in a working AI model\'s details signs in again right there', async () => {
      state.appAuth.connectionHealth = { providers: [] };
      nav.prompt.mockResolvedValue('sk-rotated');
      mountPage(); await flushPromises();
      await row('deepseek').find('.name-text').trigger('click'); await flushPromises();
      await wrapper.find('[data-testid="apps-drawer"] [data-action="reconnect"]').trigger('click'); await flushPromises();
      expect(dispatch).toHaveBeenCalledWith('appAuth/saveApiKey', { providerId: 'deepseek', apiKey: 'sk-rotated' });
      stayedHere();
    });

    it('Add connection connects an AI model right in the picker', async () => {
      getters['appAuth/connectedApps'] = [];
      nav.prompt.mockResolvedValue('sk-first');
      mountPage(); await flushPromises();
      await apps().vm.act('add'); await flushPromises();
      await wrapper.findComponent(AddConnectionModal).props('connect')({ id: 'deepseek', name: 'DeepSeek', ai: true, connectionType: 'apikey' });
      await flushPromises();
      expect(dispatch).toHaveBeenCalledWith('appAuth/saveApiKey', { providerId: 'deepseek', apiKey: 'sk-first' });
      stayedHere();
    });

    it('an old link to an AI model opens its own page, with its sign-in on it', async () => {
      getters['appAuth/connectedApps'] = [];
      state.appAuth.connectionHealth = { providers: [] };
      providerAuthService.getCapabilities.mockResolvedValue({ capabilities: ['oauth-pkce'] });
      providerAuthService.startOAuth.mockResolvedValue({ authUrl: 'https://claude.test/authorize', sessionId: 's1' });
      providerAuthService.exchangeOAuth.mockResolvedValue({ success: true });
      nav.prompt.mockResolvedValue('code#state');
      mountPage('claude-code'); await flushPromises();
      const page = wrapper.findComponent(FocusedConnection);
      expect(page.text()).not.toContain('Open Settings');
      await page.find('.focused-primary').trigger('click'); await flushPromises();
      expect(providerAuthService.exchangeOAuth).toHaveBeenCalledWith('claude-code', { sessionId: 's1', codeState: 'code#state' });
      expect(nav.go).not.toHaveBeenCalledWith({ page: 'settings' });
      expect(nav.studio).not.toHaveBeenCalled();
    });

    it('the Apps page loads how each connection signs in as soon as it opens', async () => {
      mountPage(); await flushPromises();
      expect(dispatch).toHaveBeenCalledWith('appAuth/fetchAllProviders');
    });

    it('before the catalogue has loaded, Reconnect on Claude Code still signs in right here, never in chat', async () => {
      state.appAuth.allProviders = [];
      providerAuthService.getCapabilities.mockResolvedValue({ capabilities: ['oauth-pkce'] });
      providerAuthService.startOAuth.mockResolvedValue({ authUrl: 'https://claude.test/authorize', sessionId: 's1' });
      providerAuthService.exchangeOAuth.mockResolvedValue({ success: true });
      nav.prompt.mockResolvedValue('code#state');
      await reconnect('claude-code');
      expect(providerAuthService.exchangeOAuth).toHaveBeenCalledWith('claude-code', { sessionId: 's1', codeState: 'code#state' });
      expect(nav.ask).not.toHaveBeenCalled();
      stayedHere();
    });

    it('before the catalogue has loaded, Reconnect on a key loads it first and asks for the key right here', async () => {
      state.appAuth.allProviders = [];
      withDispatch({ 'appAuth/fetchAllProviders': () => { state.appAuth.allProviders = [...MODEL_PROVIDERS]; } });
      nav.prompt.mockResolvedValue('sk-late');
      await reconnect('deepseek');
      expect(dispatch).toHaveBeenCalledWith('appAuth/saveApiKey', { providerId: 'deepseek', apiKey: 'sk-late' });
      expect(nav.ask).not.toHaveBeenCalled();
      stayedHere();
    });

    it('no sign-in path in the shared sign-in leaves the page', () => {
      expect(signInSource).not.toMatch(/nav\.(go|studio|openScreen)\(/);
    });
  });

  it('Test connection, in a working row\'s menu, runs the health check and says how it went', async () => {
    getters['apps/installed'] = [gmail];
    getters['appAuth/connectedApps'] = ['google'];
    state.appAuth.connectionHealth = { providers: [{ provider: 'google', status: 'healthy', lastChecked: new Date().toISOString(), details: { email: 'nathan@example.com' } }] };
    mountPage(); await flushPromises();
    expect(row('google').text()).toContain('nathan@example.com');
    // A working connection needs nothing in its row; the test is one menu away.
    expect(row('google').find('.col-status [data-action="test"]').exists()).toBe(false);
    await row('google').find('[aria-label="More actions"]').trigger('click'); await flushPromises();
    await row('google').find('[data-action="test"]').trigger('click'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('appAuth/checkConnectionHealth');
    expect(nav.toast).toHaveBeenCalledWith('Google works.');
  });

  it('the Plugins chip opens Plugins, searched for that connection', async () => {
    getters['apps/installed'] = [gmail];
    getters['appAuth/connectedApps'] = ['google'];
    mountPage(); await flushPromises();
    await row('google').find('[data-action="show-plugins"]').trigger('click'); await flushPromises();
    expect(nav.go).toHaveBeenLastCalledWith({ page: 'connectors', tab: 'plugins' });
    expect(wrapper.find('[data-testid="apps-search"]').element.value).toBe('Google');
    expect(wrapper.findAll('[data-row]').map((r) => r.attributes('data-row'))).toEqual(['gmail-plugin']);
  });

  it('the connections list has no checkboxes; each row acts on its own', async () => {
    mountPage(); await flushPromises();
    expect(wrapper.find('[data-section="connections"] .cb input').exists()).toBe(false);
  });
});

describe('Apps page: Add connection', () => {
  it('lists every service, and offers an app that is missing as a custom app', async () => {
    mountPage(); await flushPromises();
    await wrapper.find('.page-head [data-action="add"]').trigger('click'); await flushPromises();
    const modal = () => wrapper.find('[data-testid="add-connection"]');
    expect(modal().findAll('[data-item]').map((i) => i.attributes('data-item'))).toEqual(['github', 'google', 'notion']);
    expect(modal().find('[data-action="custom-app"]').exists()).toBe(true);
    await modal().find('[data-testid="add-search"]').setValue('Acme CRM'); await flushPromises();
    expect(modal().find('[data-section="no-match"]').text()).toContain('Add “Acme CRM” as a custom app');
    await modal().find('[data-action="custom-app-named"]').trigger('click'); await flushPromises();
    expect(modal().find('#za-ca-name').element.value).toBe('Acme CRM');
    await modal().find('#za-ca-key').setValue('k-123');
    await modal().find('form').trigger('submit'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('appAuth/createProvider', expect.objectContaining({ name: 'Acme CRM', connectionType: 'apikey', icon: 'custom' }));
    const saved = dispatch.mock.calls.find(([a]) => a === 'appAuth/saveApiKey');
    expect(saved[1]).toEqual({ providerId: expect.stringMatching(/^custom-acme-crm-[a-z0-9]{4}$/), apiKey: 'k-123' });
    expect(nav.toast).toHaveBeenCalledWith('Acme CRM connected.');
    expect(modal().exists()).toBe(false);
  });

  it('a custom app needs a name that is not already listed, and a key', async () => {
    mountPage(); await flushPromises();
    await wrapper.find('.page-head [data-action="add"]').trigger('click'); await flushPromises();
    const modal = () => wrapper.find('[data-testid="add-connection"]');
    await modal().find('[data-action="custom-app"]').trigger('click'); await flushPromises();
    await modal().find('form').trigger('submit'); await flushPromises();
    expect(modal().findAll('.err').map((e) => e.text())).toEqual(['Enter the app’s name', 'Paste the API key']);
    await modal().find('#za-ca-name').setValue('google');
    await modal().find('#za-ca-key').setValue('k');
    await modal().find('form').trigger('submit'); await flushPromises();
    expect(modal().find('.err').text()).toBe('google is already in the list. Connect it from there.');
    expect(dispatch.mock.calls.some(([a]) => a === 'appAuth/createProvider')).toBe(false);
  });

  it('an app with its own sign-in page is pointed at a plugin Annie can build', async () => {
    mountPage(); await flushPromises();
    await wrapper.find('.page-head [data-action="add"]').trigger('click'); await flushPromises();
    const modal = () => wrapper.find('[data-testid="add-connection"]');
    await modal().find('[data-action="custom-app"]').trigger('click'); await flushPromises();
    await modal().find('#za-ca-name').setValue('Northwind');
    await modal().find('[data-type="oauth"]').trigger('click'); await flushPromises();
    await modal().find('[data-action="ask-annie"]').trigger('click'); await flushPromises();
    expect(nav.ask).toHaveBeenCalledWith(expect.stringContaining('Build a plugin that connects AGNT to Northwind'));
    expect(modal().exists()).toBe(false);
  });

  it('team connections: the switch lists the team’s, and Connect for the team posts a named one', async () => {
    team.team = { id: 't1', name: 'bravo', role: 'owner' };
    let saved = [];
    teamRequest.mockImplementation(async (path, options = {}) => {
      if (options.method === 'POST') { saved = [{ id: 'c1', ...JSON.parse(options.body) }]; return {}; }
      return saved;
    });
    mountPage(); await flushPromises();
    await wrapper.find('[data-scope="team"]').trigger('click'); await flushPromises();
    expect(wrapper.find('[data-section="empty"]').text()).toContain('No team connections yet');
    await wrapper.find('.page-head [data-action="add"]').trigger('click'); await flushPromises();
    const modal = () => wrapper.find('[data-testid="add-connection"]');
    await modal().find('[data-testid="team-connection-name"]').setValue('Company GitHub');
    await modal().find('[data-item="github"] [data-action="connect"]').trigger('click'); await flushPromises();
    expect(teamRequest).toHaveBeenCalledWith('/t1/connections', { method: 'POST', body: JSON.stringify({ providerId: 'github', name: 'Company GitHub' }) });
    expect(row('team:c1').text()).toContain('Company GitHub');
  });
});

describe('Apps page: Plugins, MCP servers, Email & webhooks', () => {
  it('Plugins: each row shows the sign-in it needs; Uninstall confirms and uninstalls', async () => {
    getters['apps/installed'] = [gmail];
    mountPage(null, 'plugins'); await flushPromises();
    expect(row('gmail-plugin').text()).toContain('Not connected');
    await openMenu('gmail-plugin');
    await row('gmail-plugin').find('[data-action="uninstall"]').trigger('click'); await flushPromises();
    expect(nav.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Uninstall Gmail?', danger: true }));
    expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining('/plugins/gmail-plugin?mode=clean'), { method: 'DELETE' });
    expect(nav.toast).toHaveBeenCalledWith('Gmail uninstalled.');
  });

  it('Plugins lead with the Market; building opens the Forge', async () => {
    mountPage(null, 'plugins'); await flushPromises();
    await wrapper.find('.page-head [data-action="browse"]').trigger('click');
    expect(nav.go).toHaveBeenLastCalledWith({ page: 'market' });
    await wrapper.find('.page-head [data-action="build"]').trigger('click');
    expect(nav.studio).toHaveBeenLastCalledWith('PluginsScreen');
  });

  it('MCP: Test says what the server answered; Remove confirms; Add opens the MCP manager in place', async () => {
    state.mcpServers.servers = [{ name: 'git', transport: { type: 'stdio' } }];
    mountPage(null, 'mcp'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('mcpServers/fetchServers');
    expect(row('git').text()).toContain('Not checked');
    await row('git').find('[data-action="mcp-test"]').trigger('click'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('mcpServers/testConnection', 'git');
    expect(row('git').text()).toContain('Responding');
    expect(row('git').text()).toContain('3 tools');
    await openMenu('git');
    await row('git').find('[data-action="mcp-remove"]').trigger('click'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('mcpServers/deleteServer', 'git');
    await wrapper.find('.page-head [data-action="mcp-manage"]').trigger('click'); await flushPromises();
    expect(wrapper.find('.mcp-stub').text()).toBe('compact');
    expect(appsShown()).toBe(false);
    await wrapper.find('.focused-mcp .focused-page-back').trigger('click'); await flushPromises();
    expect(appsShown()).toBe(true);
  });

  it('Email & webhooks: copy an address or URL, and remove a webhook', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    state.webhooks.webhooks = [{ id: 7, workflow_id: 'w2', workflow_name: 'Leads', workflow_status: 'listening', webhook_url: 'https://hooks.example/x', method: 'POST', auth_type: 'none' }];
    state.emailListeners.emailListeners = [{ id: 3, workflow_id: 'w1', workflow_name: 'Inbox', workflow_status: 'stopped', email_address: 'workflow-1@agnt.gg' }];
    mountPage(null, 'triggers'); await flushPromises();
    expect(wrapper.findAll('[data-row]').map((r) => r.attributes('data-row'))).toEqual(['email:3', 'webhook:7']);
    await openMenu('webhook:7');
    await row('webhook:7').find('[data-action="copy"]').trigger('click'); await flushPromises();
    expect(writeText).toHaveBeenCalledWith('https://hooks.example/x');
    expect(nav.toast).toHaveBeenCalledWith('Webhook URL copied.');
    await openMenu('webhook:7');
    await row('webhook:7').find('[data-action="remove-webhook"]').trigger('click'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('webhooks/deleteWebhook', 'w2');
    expect(row('email:3').find('[data-action="remove-webhook"]').exists()).toBe(false);
  });

  // The licence usually arrives after the page mounts; asking only at mount showed none.
  it('loads triggers once the licence arrives, even after the page mounted', async () => {
    license.mail = false;
    license.hooks = false;
    mountPage(); await flushPromises();
    expect(dispatch.mock.calls.some(([a]) => a === 'emailListeners/fetchEmailListeners')).toBe(false);
    license.mail = true;
    license.hooks = true;
    await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('emailListeners/fetchEmailListeners');
    expect(dispatch).toHaveBeenCalledWith('webhooks/fetchWebhooks');
  });

  it('without Pro, Email & webhooks offers Go Pro and asks the server for nothing', async () => {
    license.mail = false;
    license.hooks = false;
    mountPage(null, 'triggers'); await flushPromises();
    expect(wrapper.find('[data-section="locked"]').text()).toContain('Email and webhook triggers are included with AGNT Pro');
    expect(dispatch.mock.calls.some(([a]) => a === 'webhooks/fetchWebhooks' || a === 'emailListeners/fetchEmailListeners')).toBe(false);
    await wrapper.find('[data-action="upgrade"]').trigger('click'); await flushPromises();
    expect(wrapper.find('.upgrade-stub').exists()).toBe(true);
  });
});

describe('A plugin in full (app:<name>)', () => {
  it('opens direct and browser-back plugin links, including packages loaded after mount', async () => {
    getters['apps/available'] = []; mountPage('app:research'); await flushPromises();
    expect(wrapper.text()).toContain('This plugin isn’t available');
    getters['apps/available'] = [pack, gmail]; await flushPromises();
    expect(detail().find('.ap-detail-name').text()).toBe('Research');
    expect(appsShown()).toBe(false);
    await wrapper.setProps({ item: 'app:gmail-plugin' }); await flushPromises();
    expect(detail().find('.ap-detail-name').text()).toBe('Gmail');
    await wrapper.setProps({ item: null }); await flushPromises();
    expect(wrapper.find('.ap-detail').exists()).toBe(false);
    expect(appsShown()).toBe(true);
  });

  it('Back returns to the section you came from, as you left it', async () => {
    getters['apps/installed'] = [gmail];
    mountPage(null, 'plugins'); await flushPromises();
    await wrapper.find('[data-testid="apps-search"]').setValue('gm');
    await openMenu('gmail-plugin');
    await row('gmail-plugin').find('[data-action="details"]').trigger('click'); await flushPromises();
    expect(nav.go).toHaveBeenLastCalledWith({ page: 'connectors', item: 'app:gmail-plugin' });
    expect(wrapper.findComponent(AppsSection).props('selectedPlugin')).toBe('gmail-plugin');
    await wrapper.find('[data-action="back"]').trigger('click'); await flushPromises();
    expect(nav.go).toHaveBeenLastCalledWith({ page: 'connectors', tab: 'plugins' });
    expect(heading()).toBe('Plugins');
    expect(wrapper.find('[data-testid="apps-search"]').element.value).toBe('gm');
  });

  it('uses the inspected shared install flow, including consent and refreshed installed state', async () => {
    mountPage('app:research'); await flushPromises();
    await detail().find('[data-action="install"]').trigger('click'); await flushPromises();
    expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining('/plugins/inspect/research'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('full access') }));
    expect(dispatch.mock.calls.filter(([a]) => a === 'marketplace/installPlugin')).toEqual([['marketplace/installPlugin', { pluginName: 'research' }]]);
    expect(wrapper.text()).toContain('Research installed.');
  });

  it('cancelled installation never invokes the installer', async () => {
    confirm.mockResolvedValue(false); mountPage('app:research'); await flushPromises();
    await detail().find('[data-action="install"]').trigger('click'); await flushPromises();
    expect(dispatch.mock.calls.some(([a]) => a === 'marketplace/installPlugin')).toBe(false);
  });

  it('Connect in the details starts the sign-in there, and Reconnect shows connected once health is re-read', async () => {
    getters['appAuth/connectedApps'] = ['google'];
    state.appAuth.connectionHealth = { providers: [{ provider: 'google', status: 'error' }] };
    mountPage('app:gmail-plugin'); await flushPromises();
    const button = detail().find('[data-section="sign-in"] [data-action="connect"]');
    expect(button.text()).toBe('Reconnect');
    await button.trigger('click'); await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('appAuth/requestOAuthUrl', 'google');
    expect(wrapper.findComponent(FocusedConnection).exists()).toBe(false);
    state.appAuth.connectionHealth = { providers: [{ provider: 'google', status: 'healthy' }] };
    await closePopup();
    expect(dispatch).toHaveBeenCalledWith('appAuth/checkConnectionHealth');
    expect(detail().find('[data-section="sign-in"] .ap-connected').exists()).toBe(true);
  });

  it('a plugin billed through an AI model key takes that key right in its details', async () => {
    state.appAuth.allProviders.push({ id: 'openrouter', name: 'OpenRouter', connection_type: 'apikey' });
    getters['apps/available'] = [{ name: 'video', tools: [tool('video-generate', 'openrouter')] }];
    nav.prompt.mockResolvedValue('sk-or');
    mountPage('app:video'); await flushPromises();
    nav.go.mockClear();
    await detail().find('[data-section="sign-in"] [data-action="ai-models"]').trigger('click'); await flushPromises();
    expect(nav.prompt).toHaveBeenCalledWith(expect.objectContaining({ title: 'Connect OpenRouter', secret: true }));
    expect(dispatch).toHaveBeenCalledWith('appAuth/saveApiKey', { providerId: 'openrouter', apiKey: 'sk-or' });
    expect(nav.go).not.toHaveBeenCalled();
  });

  it('installed widgets open in the Library', async () => {
    getters['apps/installed'] = [pack]; getters['widgetDefinitions/allDefinitions'] = [{ id: 'w1' }];
    apiFetch.mockResolvedValue({ ok: true, json: async () => ({ success: true, assets: [{ asset_type: 'widget', asset_slug: 'board', local_id: 'w1' }] }) });
    mountPage('app:research'); await flushPromises();
    await detail().find('[data-group="widgets"] [data-action="open-widget"]').trigger('click');
    expect(nav.go).toHaveBeenLastCalledWith({ page: 'library', tab: 'widgets', item: 'w1' });
  });

  it('the Forge is offered only on a plugin you built', async () => {
    getters['apps/installed'] = [pack];
    mountPage('app:research'); await flushPromises();
    expect(detail().find('[data-action="edit-in-forge"]').exists()).toBe(false);
    wrapper.unmount();
    state.pluginBuilder = { builtPluginNames: ['research'] };
    try {
      mountPage('app:research'); await flushPromises();
      await detail().find('[data-action="edit-in-forge"]').trigger('click');
      expect(nav.studio).toHaveBeenLastCalledWith('PluginsScreen', { select: { kind: 'plugin', id: 'research' } });
    } finally {
      delete state.pluginBuilder;
    }
  });

  it('a ready plugin leads with trying it, which asks Annie', async () => {
    getters['apps/installed'] = [gmail]; getters['appAuth/connectedApps'] = ['google'];
    mountPage('app:gmail-plugin'); await flushPromises();
    const lead = detail().find('.ap-detail-actions .ap-btn.primary');
    expect(lead.attributes('data-action')).toBe('try');
    await lead.trigger('click');
    expect(nav.ask).toHaveBeenLastCalledWith('Use Gmail to ');
  });
});

describe('Old links', () => {
  it('an account link renders its page and returns to Apps', async () => {
    mountPage('google'); await flushPromises();
    expect(wrapper.findComponent(FocusedConnection).props('cardId')).toBe('google');
    await wrapper.find('.focused-page-back').trigger('click'); await flushPromises();
    expect(wrapper.findComponent(FocusedConnection).exists()).toBe(false);
    expect(appsShown()).toBe(true);
  });

  it('Edit app on a custom app opens the provider editor, and Back returns', async () => {
    state.appAuth.allProviders.push({ id: 'custom-acme-k3x9', name: 'Acme', connection_type: 'apikey', is_global: '0', created_by: 'me' });
    getters['appAuth/connectedApps'] = ['custom-acme-k3x9'];
    mountPage(); await flushPromises();
    expect(row('custom-acme-k3x9').text()).toContain('Custom app');
    await row('custom-acme-k3x9').find('.name-text').trigger('click'); await flushPromises();
    await wrapper.find('[data-testid="apps-drawer"] [data-action="edit-app"]').trigger('click'); await flushPromises();
    expect(wrapper.find('.integrations-stub').text()).toBe('embedded');
    expect(appsShown()).toBe(false);
    await wrapper.find('.focused-integrations .focused-page-back').trigger('click'); await flushPromises();
    expect(appsShown()).toBe(true);
  });
});
