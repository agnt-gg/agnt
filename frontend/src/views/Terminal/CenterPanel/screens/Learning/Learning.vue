<template>
  <BaseScreen
    screenId="LearningScreen"
    :leftPanelProps="{ activeSection: 'learning' }"
    :panelProps="rightPanelProps"
    @panel-action="handlePanel"
    @screen-change="(screen, opts) => $emit('screen-change', screen, opts)"
  >
    <template #default>
      <LearningBoard
        :data="snapshot"
        :rsi="rsiOverview"
        :waiting="waiting"
        :busy="busy"
        :error="error"
        :progress="progress"
        :selected-key="selectedKey"
        @select="item => (selected = item)"
        @refresh="refresh"
        @pause="paused => mutate('/settings', { paused })"
        @approve="approve"
        @dismiss="dismiss"
        @keep="keep"
        @undo="undo"
        @spread="spread"
        @run-cycle="runCycle"
        @rsi-config="updateRsiConfig"
        @merge-rsi-branch="mergeRsiBranch"
        @reject-rsi-branch="rejectRsiBranch"
        @revert-proposal="revertProposal"
        @accept-insights="acceptInsights"
        @reject-insights="rejectInsights"
        @stop="stopRequested = true"
      />
    </template>
  </BaseScreen>
</template>
<script setup>
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import BaseScreen from '../../BaseScreen.vue';
import LearningBoard from './LearningBoard.vue';
import { useStore } from 'vuex';
import { API_CONFIG } from '@/tt.config.js';
import { learningPanelRoute } from './learningPanelRoute.js';
import { startTrials, refusedSentence } from './startTrials.js';
import { useEscalationQueue } from '@/composables/useEscalationQueue.js';

const store = useStore();
const emit = defineEmits(['screen-change']);
const empty = () => ({ settings: { paused: false }, findings: [], trials: [], policies: [], proposals: [], coverage: { events: 0, work: 0 } });
const emptyRsi = () => ({ config: { paused: false, landingMode: 'supervised', proposerRunner: 'claude', adversaryRunner: 'codex' }, receipts: [], branches: [], ore: { available: false, topClusters: [] }, lineage: { elitesByLever: {}, totalNodes: 0 }, canary: { armed: false, status: 'idle', regressions: [] }, graveyardCount: 0, kernels: [], vault: { sealed: false, fileCount: 0 } });
const snapshot = ref(empty()), rsiOverview = ref(emptyRsi()), busy = ref(false), error = ref('');
let controller = null, disposed = false;

// ── The learning loop (findings → trials → policies) ──
async function request(path, body) {
  const token = localStorage.getItem('token'); if (!token) throw new Error('Sign in to view account learning.');
  const response = await fetch(API_CONFIG.BASE_URL + '/learning' + path, { method: body ? 'POST' : 'GET', credentials: 'include', signal: controller?.signal, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const result = await response.json(); if (token !== localStorage.getItem('token')) throw new DOMException('Account changed', 'AbortError'); if (!response.ok) throw new Error(result.error || 'Learning is unavailable.'); return result;
}
async function refresh() {
  if (disposed || busy.value) return; busy.value = true; error.value = ''; controller = new AbortController();
  try {
    const [summaryRes, rsiRes] = await Promise.all([
      request(''),
      request('/rsi-overview').catch(() => ({ rsi: emptyRsi() })),
      store.dispatch('insights/fetchEscalated'),
    ]);
    snapshot.value = summaryRes;
    rsiOverview.value = rsiRes?.rsi || emptyRsi();
  }
  catch (e) { if (e.name !== 'AbortError') error.value = e.message; }
  finally { busy.value = false; }
}
const REASONS = { insufficient_baseline: 'More known baseline calls are needed before starting this trial.', stale_finding: 'Evidence changed. Refresh and review the latest proposal.', stale_trial: 'This trial changed. Refresh before continuing.', learning_paused: 'Resume learning before activating a change.', overlapping_trial: 'A trial for this tool is already running.' };
async function mutate(path, body) { if (busy.value || disposed) return; busy.value = true; error.value = ''; controller = new AbortController(); try { await request(path, body); snapshot.value = await request(''); } catch (e) { if (e.name !== 'AbortError') error.value = REASONS[e.message] || e.message; } finally { busy.value = false; } }
const trialBody = item => ({ revision: item.revision, candidateHash: item.candidate_hash, durationDays: 7, minimumSamples: 20 });
const approve = item => mutate('/findings/' + item.id + '/approve', trialBody(item));
/** A kept fix, tried on other tools with the same problem: one trial each, started one at a time. */
async function spread(findings) {
  if (busy.value || disposed || !findings?.length) return;
  busy.value = true; error.value = ''; controller = new AbortController();
  try {
    const outcome = await startTrials(findings, (finding) => request('/findings/' + finding.id + '/approve', trialBody(finding)), (e) => REASONS[e.message] || e.message);
    snapshot.value = await request('');
    error.value = refusedSentence(outcome);
  } catch (e) { if (e.name !== 'AbortError') error.value = e.message; }
  finally { busy.value = false; }
}
const dismiss = item => mutate('/findings/' + item.id + '/dismiss', { revision: item.revision });
const keep = item => mutate('/trials/' + item.id + '/keep', { revision: item.revision, candidateHash: item.candidate_hash });
const undo = item => mutate('/trials/' + item.id + '/undo', { revision: item.revision });
const runCycle = () => mutateRsi('/rsi/run', {});
const updateRsiConfig = patch => mutateRsi('/rsi/config', patch);
const mergeRsiBranch = slug => mutateRsi('/rsi/branches/' + encodeURIComponent(slug) + '/merge', {});
const rejectRsiBranch = slug => mutateRsi('/rsi/branches/' + encodeURIComponent(slug) + '/reject', {});
async function mutateRsi(path, body) {
  if (busy.value || disposed) return; busy.value = true; error.value = ''; controller = new AbortController();
  try {
    await request(path, body);
    const rsiRes = await request('/rsi-overview').catch(() => null);
    if (rsiRes?.rsi) rsiOverview.value = rsiRes.rsi;
  } catch (e) { if (e.name !== 'AbortError') error.value = e.message; }
  finally { busy.value = false; }
}
const verifyProposal = item => mutate('/proposals/' + item.id + '/verify', {});
const promoteProposal = item => mutate('/proposals/' + item.id + '/promote', { revision: item.revision, candidateHash: item.candidate_hash });
const revertProposal = item => mutate('/proposals/' + item.id + '/revert', { revision: item.revision });

// ── The escalation queue (insights waiting for a yes or no) ──
const waiting = computed(() => store.getters['insights/escalatedInsights'] || []);
// Shares the page's busy flag and error line with the learning loop above.
const { progress, stopRequested, accept: acceptInsights, reject: rejectInsights } = useEscalationQueue(store, { busy, error, isDisposed: () => disposed });

// ── Selection → right panel ──
const selected = ref(null);
const selectedKey = computed(() => (selected.value ? selected.value.kind + ':' + selected.value.id : ''));
// Keep the receipt current, and drop it once its item is gone (accepted,
// rejected, dismissed, or closed elsewhere).
watch([snapshot, waiting], () => {
  const item = selected.value; if (!item) return;
  const rows = item.kind === 'insight' ? waiting.value : item.kind === 'finding' ? snapshot.value.findings : item.kind === 'proposal' ? (snapshot.value.proposals || []) : snapshot.value.trials;
  const updated = rows.find(row => row.id === item.id);
  selected.value = updated ? { ...updated, ...(item.kind === 'proposal' ? { proposalKind: updated.kind } : {}), kind: item.kind } : null;
});
const rightPanelProps = computed(() => ({
  selected: selected.value,
  busy: busy.value,
  paused: !!snapshot.value.settings.paused,
  summary: {
    waiting: waiting.value.length,
    attention: snapshot.value.findings.filter(x => x.state === 'detected' && x.occurrences >= 3 && x.independent_runs >= 2).length + snapshot.value.trials.filter(x => x.state === 'reviewed').length + (snapshot.value.proposals || []).filter(x => x.state === 'verified').length,
    watching: snapshot.value.trials.filter(x => x.state === 'watching').length,
    learned: snapshot.value.policies.filter(x => x.state === 'active').length + (snapshot.value.proposals || []).filter(x => x.state === 'promoted').length,
  },
}));
const VERBS = { approve, dismiss, keep, undo, 'verify-proposal': verifyProposal, 'promote-proposal': promoteProposal, 'revert-proposal': revertProposal, accept: item => acceptInsights([item.id]), reject: item => rejectInsights([item.id]), close: () => (selected.value = null) };

// Learning shares the Settings nav: every row in it must lead somewhere from
// here (a Settings section opens Settings on that section). The right panel
// speaks in `learning` actions, performed here.
function handlePanel(action, payload) {
  if (action === 'learning') { VERBS[payload?.verb]?.(payload.item); return; }
  const target = learningPanelRoute(action, payload); if (target) emit('screen-change', target.screen, target.opts);
}
watch(() => store.state.userAuth?.user?.id || store.state.userAuth?.userId, () => { controller?.abort(); snapshot.value = empty(); selected.value = null; error.value = ''; });
onMounted(refresh);
onBeforeUnmount(() => { disposed = true; controller?.abort(); snapshot.value = empty(); });
</script>
