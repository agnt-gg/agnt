/**
 * Sign-in actions for an app card, run where the click happened.
 *
 * Connect used to open the account's own page, where a second Connect button
 * started the sign-in: two clicks for one intent (reported 2026-10-26, "user
 * clicks are sacred"). Every caller now starts the sign-in itself: OAuth opens
 * the provider's consent popup, an API key is asked for in one dialog, and
 * disconnect confirms in place. The account page uses the same functions, so
 * the two entry points cannot drift.
 *
 * Errors are surfaced, never swallowed: `error` holds the last failure for a
 * page that shows it inline, and `nav.toast` reports it everywhere else.
 *
 * A plugin's own sign-in (services/pluginSignIn.js) exists only in this
 * install, so every action below runs it locally instead of through appAuth.
 * A provider on this computer (Claude Code, Codex...) signs in through
 * services/localProviderSignIn.js, in this page's dialogs too: no sign-in
 * sends anyone to another page.
 */
import { ref, onMounted, onBeforeUnmount } from 'vue';
import { CLI_DISCONNECT_ACTIONS } from './focusedModel.js';
import { describeApps } from '@/services/appCards.js';
import providerAuthService from '@/services/providerAuthService.js';
import { findPluginSignIn, connectPluginSignIn, savePluginApiKey, disconnectPluginSignIn } from '@/services/pluginSignIn.js';
import { signInLocalProvider } from '@/services/localProviderSignIn.js';
import { CLI_PROVIDER_IDS } from '@/store/auth/appAuthActions.js';
import { isTrustedOAuthMessageOrigin, hasOAuthMessagePayload } from '@/utils/oauthMessageOrigin.js';

const POPUP = { width: 600, height: 700 };

/**
 * @param {object}   deps
 * @param {object}   deps.store     the Vuex store
 * @param {object}   deps.nav       focusedNav (toast, confirm, prompt, studio, ask)
 * @param {Function} deps.findCard  id => the current app card, re-read after a sign-in
 */
export function useAppSignIn({ store, nav, findCard }) {
  const busy = ref(false);
  const error = ref('');
  let popupTimer = null;

  function catalogueEntry(providerId) {
    const wanted = String(providerId || '').toLowerCase();
    return (store.state.appAuth?.allProviders || []).find((p) => String(p.id).toLowerCase() === wanted) || null;
  }

  // The catalogue keeps its own id casing ('Slack'); the auth endpoints want it.
  function catalogueId(card) {
    const entry = catalogueEntry(card?.providerId);
    return entry ? String(entry.id) : card?.providerId;
  }

  /** The card for a provider id: its app or model card, else one built from its catalogue entry. */
  function cardFor(providerId, fallback = {}) {
    const card = findCard(providerId);
    if (card) return card;
    const entry = catalogueEntry(providerId) || {};
    const type = entry.connectionType ?? entry.connection_type ?? fallback.connectionType ?? '';
    return {
      id: String(providerId).toLowerCase(),
      providerId: entry.id ? String(entry.id).toLowerCase() : String(providerId).toLowerCase(),
      name: entry.name || fallback.name || providerId,
      connectionType: String(type).toLowerCase(),
      status: 'connect',
      apps: [],
      suggested: [],
    };
  }

  /** Signs in on this computer, not through the AGNT cloud: Claude Code, Codex, Antigravity... */
  function isLocal(card) {
    const id = String(card?.providerId || '').toLowerCase();
    return CLI_PROVIDER_IDS.includes(id) || card?.connectionType === 'cli' || !!catalogueEntry(id)?.localOnly;
  }

  function fail(message) {
    error.value = message;
    nav.toast(message);
    return false;
  }

  const pluginFor = (card) => findPluginSignIn(store.state.appAuth?.allProviders, card?.providerId);

  async function refreshAfterSignIn() {
    await store.dispatch('appAuth/refreshAfterConnect').catch((e) => console.warn('[sign-in] refresh failed:', e?.message || e));
    await store.dispatch('appAuth/checkConnectionHealth').catch((e) => console.warn('[sign-in] health check failed:', e?.message || e));
  }

  // The plugin flows ask through this page's dialogs and report through its toast.
  const pluginUi = {
    prompt: ({ title, message, confirmText, secret }) => nav.prompt({ title, message, confirmText, secret, placeholder: '' }),
    confirm: ({ title, message, confirmText }) => nav.confirm({ title, message, confirmText }),
    done: (_title, message) => nav.toast(message),
    error: (_title, message) => fail(message),
    refresh: refreshAfterSignIn,
  };

  /** Connect or reconnect a plugin's own sign-in; resolves true once connected. */
  async function signInPlugin(plugin) {
    error.value = '';
    busy.value = true;
    try {
      return await connectPluginSignIn(plugin, pluginUi);
    } finally {
      busy.value = false;
    }
  }

  /** A provider on this computer, signed in by the method its backend offers; resolves true once connected. */
  async function signInLocal(card) {
    error.value = '';
    busy.value = true;
    try {
      const connected = await signInLocalProvider(card, { store, ui: { confirm: nav.confirm, prompt: nav.prompt, toast: nav.toast } });
      if (!connected) return false;
      await refreshAfterSignIn();
      nav.toast(`${card.name} connected.`);
      return true;
    } catch (e) {
      return fail(`Couldn’t connect ${card.name}. ${e?.message || e}`);
    } finally {
      busy.value = false;
    }
  }

  /** OAuth: the provider's consent page in a popup; resolves once it closes. */
  async function signInWithPopup(card) {
    const plugin = pluginFor(card);
    if (plugin) return signInPlugin(plugin);
    if (isLocal(card)) return signInLocal(card);
    error.value = '';
    busy.value = true;
    let authUrl;
    try {
      authUrl = await store.dispatch('appAuth/requestOAuthUrl', catalogueId(card));
    } catch (e) {
      busy.value = false;
      return fail(`Couldn’t start connecting ${card.name}. ${e?.message || e}`);
    }
    const left = window.screenX + (window.outerWidth - POPUP.width) / 2;
    const top = window.screenY + (window.outerHeight - POPUP.height) / 2;
    const popup = window.open(
      authUrl,
      `oauth_${catalogueId(card)}`,
      `width=${POPUP.width},height=${POPUP.height},left=${left},top=${top},toolbar=no,menubar=no,scrollbars=yes,resizable=yes`,
    );
    if (!popup) {
      busy.value = false;
      return fail('The sign-in window was blocked. Allow pop-ups for AGNT and try again.');
    }
    // Re-read connections once the popup closes. One timer at a time, cleared
    // on close and on unmount, so nothing polls after the page is gone.
    clearInterval(popupTimer);
    return new Promise((resolve) => {
      popupTimer = setInterval(async () => {
        if (!popup.closed) return;
        clearInterval(popupTimer);
        popupTimer = null;
        await store.dispatch('appAuth/refreshAfterConnect').catch((e) => console.warn('[sign-in] refresh failed:', e?.message || e));
        // A reconnect clears the failing state only once health is re-read.
        await store.dispatch('appAuth/checkConnectionHealth').catch((e) => console.warn('[sign-in] health check failed:', e?.message || e));
        busy.value = false;
        const ready = findCard(card.providerId)?.status === 'ready';
        if (ready) nav.toast(`${card.name} connected.`);
        resolve(ready);
      }, 500);
    });
  }

  /** API key: saved as given; an empty key is a no-op, not an error. */
  async function saveKey(card, key) {
    const trimmed = String(key || '').trim();
    if (!trimmed) return false;
    error.value = '';
    busy.value = true;
    try {
      const plugin = pluginFor(card);
      if (plugin) {
        await savePluginApiKey(plugin.id, trimmed);
        await refreshAfterSignIn();
      } else {
        await store.dispatch('appAuth/saveApiKey', { providerId: catalogueId(card), apiKey: trimmed });
        await store.dispatch('appAuth/checkConnectionHealth').catch((e) => console.warn('[sign-in] health check failed:', e?.message || e));
      }
      nav.toast(`${card.name} connected.`);
      return true;
    } catch (e) {
      return fail(`Couldn’t save the ${card.name} key. ${e?.message || e}`);
    } finally {
      busy.value = false;
    }
  }

  /** One dialog for the key; cancelling it does nothing. */
  async function promptForKey(card) {
    const plugin = pluginFor(card);
    if (plugin) return signInPlugin(plugin);
    const key = await nav.prompt({
      title: `Connect ${card.name}`,
      message: `Paste your ${card.name} API key. It is stored in your AGNT vault.`,
      placeholder: 'API key',
      secret: true,
      confirmText: 'Connect',
    });
    return key ? saveKey(card, key) : false;
  }

  /** Connect or reconnect, by how this card signs in. */
  async function signIn(card) {
    const plugin = pluginFor(card);
    if (plugin) return signInPlugin(plugin);
    if (isLocal(card)) return signInLocal(card);
    // A page can be clicked before the catalogue (how each provider signs in) has loaded.
    if (!card?.connectionType && card?.providerId && !catalogueEntry(card.providerId)) {
      await store.dispatch('appAuth/fetchAllProviders').catch((e) => console.warn('[sign-in] catalogue load failed:', e?.message || e));
      const known = cardFor(card.providerId, card);
      if (known.connectionType || pluginFor(known)) return signIn(known);
    }
    switch (card?.connectionType) {
      case 'oauth':
        return signInWithPopup(card);
      case 'apikey':
        return promptForKey(card);
      default:
        nav.ask(`Connect ${card?.name || 'this app'} to AGNT`);
        return Promise.resolve(false);
    }
  }

  /**
   * Disconnect after confirming. A caller disconnecting several at once asks
   * once itself (`confirmed`) and reports the outcome once (`quiet`).
   */
  async function disconnect(card, { confirmed = false, quiet = false } = {}) {
    const name = card.name;
    // One sign-in can power several apps; say which ones stop.
    const stops = describeApps(card);
    const message = stops && card.apps?.length > 1
      ? `${stops} will stop working until you connect ${name} again.`
      : `AGNT won’t be able to use ${name} until you connect it again.`;
    if (!confirmed && !(await nav.confirm({ title: `Disconnect ${name}?`, message, confirmText: 'Disconnect', danger: true }))) return false;
    error.value = '';
    busy.value = true;
    try {
      const cliAction = CLI_DISCONNECT_ACTIONS[card.providerId];
      const plugin = pluginFor(card);
      if (cliAction) {
        const result = await store.dispatch(cliAction);
        if (result && result.success === false) throw new Error(result.error || 'Failed to disconnect.');
        await store.dispatch('appAuth/fetchConnectedApps', { forceRefresh: true });
      } else if (plugin) {
        await disconnectPluginSignIn(plugin.id);
        await refreshAfterSignIn();
      } else {
        await store.dispatch('appAuth/disconnectApp', catalogueId(card));
      }
      if (!quiet) nav.toast(`${name} disconnected.`);
      return true;
    } catch (e) {
      return fail(`Couldn’t disconnect ${name}. ${e?.message || e}`);
    } finally {
      busy.value = false;
    }
  }

  // Desktop path: for the desktop app's origin, api.agnt.gg's callback page postMessages the raw
  // `code` to the opener instead of exchanging it, and the opener must POST it to /auth/callback.
  // Without this listener the popup closed and nothing was ever stored (Connectors does the same).
  async function onOAuthMessage(event) {
    if (!isTrustedOAuthMessageOrigin(event.origin)) return;
    if (!hasOAuthMessagePayload(event)) return;
    if (event.data.type !== 'oauth-callback') return;
    const { code, state } = event.data;
    try {
      const result = await providerAuthService.completeRemoteOAuthCallback({ code, state });
      if (!result?.success) throw new Error(result?.error || 'OAuth completion failed');
      await store.dispatch('appAuth/refreshAfterConnect').catch((e) => console.warn('[sign-in] refresh failed:', e?.message || e));
      await store.dispatch('appAuth/checkConnectionHealth').catch((e) => console.warn('[sign-in] health check failed:', e?.message || e));
    } catch (e) {
      busy.value = false;
      fail(`Couldn’t finish connecting the service. ${e?.message || e}`);
    }
  }

  onMounted(() => window.addEventListener('message', onOAuthMessage));
  onBeforeUnmount(() => {
    clearInterval(popupTimer);
    window.removeEventListener('message', onOAuthMessage);
  });

  return { busy, error, cardFor, signIn, signInWithPopup, saveKey, promptForKey, disconnect };
}
