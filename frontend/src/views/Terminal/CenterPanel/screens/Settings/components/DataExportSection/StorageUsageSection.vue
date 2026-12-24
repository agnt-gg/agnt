<template>
  <div class="data-panel">
    <section class="panel-card storage-usage" aria-labelledby="storage-title">
      <div class="panel-head">
        <div class="panel-title">
          <span class="panel-icon" aria-hidden="true"><i class="fas fa-hdd"></i></span>
          <div>
            <h3 id="storage-title">Storage</h3>
            <p>Volume capacity, database footprint, and temporary file maintenance.</p>
          </div>
        </div>
        <button type="button" class="text-button" :disabled="loading" @click="loadStorage">Refresh</button>
      </div>

      <p v-if="loadError" class="notice bad" role="alert">
        <i class="fas fa-exclamation-triangle" aria-hidden="true"></i>{{ loadError }}
      </p>

      <div v-else-if="volume" class="storage-meter">
        <div class="storage-meter-header">
          <span class="storage-used">{{ formatBytes(volume.usedBytes) }} of {{ formatBytes(volume.totalBytes) }} used</span>
          <span class="storage-pct" :class="volume.warningLevel">{{ volume.usedPct }}%</span>
        </div>
        <div class="storage-bar" role="progressbar" :aria-valuenow="volume.usedPct" aria-valuemin="0" aria-valuemax="100">
          <div class="storage-bar-fill" :class="volume.warningLevel" :style="{ width: volume.usedPct + '%' }"></div>
        </div>
        <p v-if="volume.warningLevel === 'critical'" class="notice bad" role="alert">
          <i class="fas fa-exclamation-triangle" aria-hidden="true"></i>
          Storage is nearly full ({{ formatBytes(volume.availableBytes) }} free). Clean temporary files or contact support to expand capacity.
        </p>
        <p v-else-if="volume.warningLevel === 'warn'" class="notice warn" role="status">
          <i class="fas fa-exclamation-circle" aria-hidden="true"></i>
          Storage is above 80% ({{ formatBytes(volume.availableBytes) }} free). Consider cleaning temporary files soon.
        </p>
      </div>

      <div v-if="database" class="storage-stats">
        <div class="stat-item">
          <span class="field-label">Database size</span>
          <span class="stat-val">{{ formatBytes(database.fileBytes) }}</span>
        </div>
        <div class="stat-item">
          <span class="field-label">Reclaimable DB pages</span>
          <span class="stat-val">{{ formatBytes(database.freeBytes) }}</span>
        </div>
        <div v-if="volume" class="stat-item">
          <span class="field-label">Available space</span>
          <span class="stat-val">{{ formatBytes(volume.availableBytes) }}</span>
        </div>
      </div>

      <div class="panel-footer">
        <p class="footer-status" aria-live="polite">
          <span v-if="actionMessage" :class="actionError ? 'bad' : 'ok'">{{ actionMessage }}</span>
          <span v-else>Automatic cleanup prunes aged temp files without touching your projects or workspaces.</span>
        </p>
        <div class="button-row">
          <button type="button" class="btn btn-quiet" :disabled="cleaning || loading" @click="runCleanup">
            <i class="fas" :class="cleaning ? 'fa-spinner fa-spin' : 'fa-broom'" aria-hidden="true"></i>
            {{ cleaning ? 'Cleaning…' : 'Clean Temp Files' }}
          </button>
          <button type="button" class="btn btn-quiet" :disabled="compacting || loading" @click="runCompact">
            <i class="fas" :class="compacting ? 'fa-spinner fa-spin' : 'fa-compress-alt'" aria-hidden="true"></i>
            {{ compacting ? 'Compacting…' : 'Compact Database' }}
          </button>
        </div>
      </div>
    </section>
  </div>
</template>

<script>
import { ref, onMounted } from 'vue';
import { API_CONFIG } from '@/tt.config.js';
import './dataPanel.css';

function authHeaders(extra = {}) {
  const token = localStorage.getItem('token');
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const val = n / Math.pow(1024, exp);
  return `${val >= 10 || exp === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[exp]}`;
}

export default {
  name: 'StorageUsageSection',
  setup() {
    const loading = ref(false);
    const loadError = ref('');
    const volume = ref(null);
    const database = ref(null);
    const cleaning = ref(false);
    const compacting = ref(false);
    const actionMessage = ref('');
    const actionError = ref(false);

    const loadStorage = async () => {
      loading.value = true;
      loadError.value = '';
      try {
        const res = await fetch(`${API_CONFIG.BASE_URL}/api/system/storage`, { headers: authHeaders() });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
        volume.value = body.volume || null;
        database.value = body.database || null;
      } catch (err) {
        loadError.value = err.message || 'Unable to load storage stats';
      } finally {
        loading.value = false;
      }
    };

    const runCleanup = async () => {
      cleaning.value = true;
      actionMessage.value = '';
      actionError.value = false;
      try {
        const res = await fetch(`${API_CONFIG.BASE_URL}/api/system/storage/cleanup`, {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.success === false) throw new Error(body.error || `HTTP ${res.status}`);
        if (body.volume) volume.value = body.volume;
        const n = body.cleanup?.filesRemoved || 0;
        const freed = formatBytes(body.cleanup?.bytesFreed || 0);
        actionMessage.value = n > 0 ? `Removed ${n} stale temp file(s), freed ${freed}.` : 'No stale temporary files found.';
      } catch (err) {
        actionError.value = true;
        actionMessage.value = err.message || 'Cleanup failed';
      } finally {
        cleaning.value = false;
      }
    };

    const runCompact = async () => {
      compacting.value = true;
      actionMessage.value = '';
      actionError.value = false;
      try {
        const res = await fetch(`${API_CONFIG.BASE_URL}/api/system/storage/compact`, {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({}),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.success === false) throw new Error(body.error || `HTTP ${res.status}`);
        actionMessage.value = 'Database compaction started in the background.';
      } catch (err) {
        actionError.value = true;
        actionMessage.value = err.message || 'Could not start compaction';
      } finally {
        compacting.value = false;
      }
    };

    onMounted(loadStorage);
    return { loading, loadError, volume, database, cleaning, compacting, actionMessage, actionError, loadStorage, runCleanup, runCompact, formatBytes };
  },
};
</script>

<style scoped>
.storage-meter { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
.storage-meter-header { display: flex; justify-content: space-between; font-size: 13px; }
.storage-used { color: var(--color-text); font-weight: 500; }
.storage-pct { font-weight: 600; color: var(--color-primary); }
.storage-pct.warn { color: var(--color-text); }
.storage-pct.critical { color: var(--color-red); }
.storage-bar { height: 8px; border-radius: 999px; background: var(--color-darker-0); overflow: hidden; border: 1px solid var(--terminal-border-color); }
.storage-bar-fill { height: 100%; border-radius: 999px; background: var(--color-primary); transition: width 0.25s ease; }
.storage-bar-fill.warn { background: var(--color-text-muted); }
.storage-bar-fill.critical { background: var(--color-red); }
.storage-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 16px; }
.stat-item { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border-radius: 8px; background: var(--color-darker-0); border: 1px solid var(--terminal-border-color); }
.stat-val { font-size: 14px; font-weight: 600; color: var(--color-text); }
.notice.warn { color: var(--color-text); }
</style>
