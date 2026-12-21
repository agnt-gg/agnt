import { initializeTeamOwnership } from './ownership/initializeTeamOwnership.js';
import { initializeGoalLifecycleVersions } from './goalLifecycleVersions.js';
import { initializeLearningSchema } from './learningSchema.js';
import { initializePreferenceSchema } from './preferenceSchema.js';
import { initializeGoalObjectives } from './goalObjectives.js';
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';
import os from 'os';
import pathManager from '../../utils/PathManager.js';
import { setupFullTextSearch } from './fts.js';
import { migrateLegacyDatabase } from './legacyMigration.js';
import { ensureWidgetLayoutRouteUniqueness } from './widgetLayoutDedupe.js';
import { installConnectionGate, withTransaction } from './connectionGate.js';
import { acquireDataDirOwnership, DEFAULT_OWNER_WAIT_MS } from './dataDirOwnership.js';
import { normalizeWorkflowJson } from '../../utils/shared/normalizeWorkflowShape.js';
import { defineCoreTables } from './schemaCore.js';
import { defineFeatureTables } from './schemaFeatures.js';
import { runDatabaseMigrations } from './migrations.js';
import { registerDbPostInitHook, runDbPostInitHooks } from './postInitHooks.js';
import { getPort } from '../../utils/runtimePorts.js';

// Canonical data dir comes from PathManager (see PRD-060). PathManager itself
// already creates the directory and falls back to a temp dir on failure.
let dbDir = pathManager.getDataDir();

// Verify write permissions at the resolved location. If it's read-only for
// some reason, fall back to a Documents/HOME-relative directory so the app
// can still boot.
try {
  const testFile = path.join(dbDir, '.test');
  fs.writeFileSync(testFile, 'test');
  fs.unlinkSync(testFile);
} catch (error) {
  console.error('Error with primary directory:', error);
  if (process.platform === 'darwin' && process.env.HOME) {
    dbDir = path.join(process.env.HOME, 'Documents', 'AGNT_Data');
  } else {
    dbDir = path.join(process.env.HOME || process.env.USERPROFILE || os.tmpdir(), 'AGNT_Data');
  }
  console.log('Falling back to:', dbDir);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
}

// One-time migration shim (PRD-060 §6.3). If a legacy or buggy install left
// agnt.db at a non-canonical location and the canonical path has no DB yet,
// copy it into place. See legacyMigration.js — this used to be an unguarded
// copyFileSync that would happily start a 30 GB copy with no free-space
// check and leave a truncated database behind if it died partway.
migrateLegacyDatabase({ dbDir });

// Database path in user's data directory
const dbPath = path.join(dbDir, 'agnt.db');
console.log('Final database path:', dbPath);

// Initialize database
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('Database initialization error:', err);
  } else {
    console.log('Database successfully initialized at:', dbPath);
  }
});

// One statement in flight on this connection; the rest wait in JavaScript, not
// on pool threads. Installed before any statement is issued, so boot work is
// ordered by the same FIFO as everything after it. See connectionGate.js.
const connectionGate = installConnectionGate(db);

// CRITICAL: PRAGMAs must be queued BEFORE createTables() below.
// sqlite3 queues operations in call order, so these will execute first.
db.serialize(() => {
  // WAL mode is required for multi-process access (main server + workflow process).
  // Without WAL, concurrent writes cause SQLITE_BUSY: database is locked.
  // Disable with SQLITE_WAL_MODE=false only for networked/NFS filesystems.
  const disableWAL = process.env.SQLITE_WAL_MODE === 'false';
  if (!disableWAL) {
    db.run('PRAGMA journal_mode = WAL', (err) => {
      if (err) {
        console.error('Failed to enable WAL mode:', err);
      } else {
        console.log('WAL mode enabled (multi-process concurrency)');
      }
    });
  } else {
    console.log('WAL mode disabled via SQLITE_WAL_MODE=false');
  }

  // Enable foreign key enforcement (required for ON DELETE CASCADE)
  db.run('PRAGMA foreign_keys = ON', (err) => {
    if (err) {
      console.error('Failed to enable foreign keys:', err);
    } else {
      console.log('Foreign key enforcement enabled');
    }
  });

  // Busy timeout: retry for up to 10s when the DB is locked.
  // Covers startup race between main process migrations and workflow process queries.
  db.run('PRAGMA busy_timeout = 10000', (err) => {
    if (err) {
      console.error('Failed to set busy_timeout:', err);
    } else {
      console.log('Busy timeout set to 10000ms');
    }
  });
});

// Function to create tables
// PRD-084-R2 §0.4: performance PRAGMA pack — documented-safe under WAL.
// - synchronous=NORMAL: WAL preserves integrity on crash; only durability of
//   the last few transactions is at risk on power loss (never corruption).
// - cache_size=-64000: 64 MB page cache (driver default is ~2 MB).
// - temp_store=MEMORY: temp b-trees (ORDER BY / GROUP BY) stay in RAM.
// - mmap_size=256 MB: page reads served via the OS memory map.
// Queued at module evaluation, so these run before createTables() below.
db.serialize(() => {
  db.run('PRAGMA synchronous = NORMAL');
  db.run('PRAGMA cache_size = -64000');
  db.run('PRAGMA temp_store = MEMORY');
  db.run('PRAGMA mmap_size = 268435456');

  // auto_vacuum can ONLY be set while the database is still empty (zero pages).
  // On an existing database this statement is silently ignored, and the only
  // way to enable it afterwards is a full VACUUM — which needs free disk space
  // equal to the whole file. Once a database has grown past the free space on
  // its volume, VACUUM is no longer possible at all — so auto_vacuum can never
  // be retrofitted, and that is exactly the state a long-lived install reaches.
  //
  // Setting it here means every NEW database (fresh install, Docker image,
  // per-tenant cloud instance) is born able to return freed pages to the OS via
  // `PRAGMA incremental_vacuum`, instead of growing monotonically forever.
  // Existing installs are unaffected: they keep reusing the freelist, which is
  // sufficient once payload externalization cuts the write rate.
  db.run('PRAGMA auto_vacuum = INCREMENTAL');
});

// ── Index creation is DEFERRED until after migrations ──────────────────────
//
// An index is derived from a table's columns, so it can only be built once the
// schema is final. `CREATE TABLE IF NOT EXISTS` supplies every column on a
// FRESH database — but on an EXISTING one it is a no-op, and the columns it
// names arrive later, from runMigrations(). An index declared inline in
// createTables() therefore works on a new install and fails on every upgrade
// across the migration that adds its column.
//
// It fails badly, in two compounding ways (both measured, node-sqlite3 v5):
//   1. The index is silently never created. `IF NOT EXISTS` did not save it;
//      the statement errored, so nothing was built and nothing said so.
//   2. A callback-less db.run emits its error on the *Statement* object. No
//      Database-level 'error' listener can catch it — verified: adding
//      db.on('error') does NOT help — so it lands as an UNCAUGHT EXCEPTION
//      and kills the process during boot.
//
// idx_content_outputs_channel did exactly this to every existing install on
// the day channel_key shipped: `SQLITE_ERROR: no such column: channel_key`,
// thrown before the migration that adds the column had run. It is the fourth
// index in this file to have the shape; the other three predate any install
// still in use and healed on their second boot, which is why they were never
// seen. It would have happened again on the next migration + index pair.
//
// So: collect index DDL next to its table (where it reads best), run it after
// runMigrations(), always with a callback. The ORDERING makes the failure
// impossible; the CALLBACK makes any future one a log line instead of a dead
// app. Enforced structurally by databaseSchemaOrder.test.js.
const deferredIndexes = [];

function createIndex(sql) {
  deferredIndexes.push(sql);
}

function createIndexes() {
  return new Promise((resolve) => {
    if (deferredIndexes.length === 0) return resolve();
    db.serialize(() => {
      let pending = deferredIndexes.length;
      let failed = 0;
      for (const sql of deferredIndexes) {
        db.run(sql, (err) => {
          if (err) {
            failed++;
            // Non-fatal by design: a missing index costs speed, never
            // correctness, and must not stop the app from starting. Loud so it
            // cannot rot silently the way the channel_key one did.
            console.error(
              `[schema] index build failed (non-fatal): ${err.message}\n         ${sql.replace(/\s+/g, ' ').trim()}`
            );
          }
          if (--pending === 0) {
            if (failed > 0) console.error(`[schema] ${failed} of ${deferredIndexes.length} indexes could not be built`);
            resolve();
          }
        });
      }
    });
  });
}

function createTables() {
  return new Promise((resolve, reject) => {
    db.serialize(() => {
      defineCoreTables(db, createIndex);
      defineFeatureTables(db, createIndex);


      // Table DDL is queued; sqlite3 runs it in call order, so a trailing
      // no-op statement resolving here means every CREATE TABLE above has
      // completed. Indexes are NOT part of this phase (see createIndexes).
      db.run(`SELECT 1`, (err) => (err ? reject(err) : resolve()));
    });
  });
}// --- Guarded build for the activity-chart covering index (2026-07-03) -------
//
// SQLite has no online index build: CREATE INDEX holds the write lock for its
// full duration (it must read every table row once). On small tables that is
// milliseconds and nobody notices; on whale installs (this table has carried
// 1.3M rows / 100+ GB of blob payload) it is minutes — long enough to storm
// every concurrent writer past the 10s busy_timeout. The guard cannot remove
// that stall, only relocate it: small tables build inline at boot, large ones
// defer to a post-boot idle window so the build doesn't collide with startup
// activity (goal processors, waking workflows). Once built, the sqlite_master
// check makes the whole path a permanent no-op.
const ACTIVITY_INDEX = {
  name: 'idx_node_executions_exec_tokens',
  sql: `CREATE INDEX IF NOT EXISTS idx_node_executions_exec_tokens
        ON node_executions(execution_id, input_tokens, output_tokens)`,
  // ~500k rows ≈ a few seconds of build. Below this an inline build is
  // imperceptible; above it the stall is long enough to break writers.
  bigTableRows: 500000,
};

// --- Covering index for the conversation list (2026-09-30) -------------------
//
// GET /content-outputs lists titles and dates, never content, yet it read
// 1,210 MB per call on a real install (2,615 rows, 1.3 GB of content). The
// list columns were added by ALTER TABLE, so they are stored physically AFTER
// `content`, and SQLite can only reach a later column by walking the row's
// whole overflow chain. The app requests this list on every load. An index
// holding every list column answers it from a few MB of index pages.
//
// Its columns MUST cover ContentOutputModel's LIST_COLUMNS exactly — one column
// missing and every row is read again — so contentOutputsListIndex.test.js
// holds the two together.
//
// Building it reads each row once (the same 1.2 GB), under the write lock, so
// it is guarded like the activity index: inline only when the table is small.
export const CONTENT_LIST_INDEX = {
  name: 'idx_content_outputs_list',
  sql: `CREATE INDEX IF NOT EXISTS idx_content_outputs_list ON content_outputs(
          user_id, channel_key, updated_at DESC,
          id, workflow_id, tool_id, content_type, conversation_id, title, is_shareable,
          group_id, last_read_at, archived_at, participants, created_at)`,
  // Rows average ~0.5 MB of content on long-lived installs, so the row count
  // that is "small" here is far lower than for node_executions.
  bigTableRows: 200,
};

// --- Recent-conversations index (2026-12-21) ---------------------------------
//
// MemorySearchService.recentConversations() filters by user_id and orders by
// updated_at DESC with LIMIT. `updated_at` sits physically after `full_history`,
// so without this index every recent-list read walks every row's full_history
// overflow chain and sorts in a temp B-tree while holding the single DB gate.
//
// Building it reads every row once under the write lock, so it is guarded like
// CONTENT_LIST_INDEX: inline on small tables, deferred to an idle window on
// large installs.
export const CONVERSATION_LOGS_USER_UPDATED_INDEX = {
  name: 'idx_conversation_logs_user_updated',
  sql: `CREATE INDEX IF NOT EXISTS idx_conversation_logs_user_updated
        ON conversation_logs(user_id, updated_at DESC)`,
  bigTableRows: 200,
};

/**
 * Build `index` on `table` now if the table is small, otherwise in an idle
 * window (see scheduleDeferredIndexBuild). A permanent no-op once it exists.
 * Never throws: a missing index costs speed, not correctness.
 */
function ensureGuardedIndex(index, table) {
  db.get(`SELECT name FROM sqlite_master WHERE type='index' AND name = ?`, [index.name], (idxErr, idxRow) => {
    if (idxErr) {
      console.error(`[migrations] ${index.name} existence check failed:`, idxErr);
      return;
    }
    if (idxRow) return;
    // MAX(rowid) is one b-tree descent; COUNT(*) would scan.
    db.get(`SELECT MAX(rowid) AS approxRows FROM ${table}`, (cntErr, r) => {
      if (cntErr) {
        console.error(`[migrations] ${index.name} row estimate failed:`, cntErr);
        return;
      }
      const approxRows = (r && r.approxRows) || 0;
      if (approxRows < index.bigTableRows) {
        db.run(index.sql, (err) => {
          if (err) console.error(`[migrations] ${index.name} build failed (will retry next boot):`, err);
        });
        return;
      }
      console.warn(
        `[migrations] ${table} has ~${approxRows.toLocaleString()} rows — deferring ${index.name} build to an idle window`
      );
      scheduleDeferredIndexBuild(index);
    });
  });
}

// Idle heuristic: mtime of the WAL sidecar. Every write from EVERY process
// (main server + WorkflowProcess child) touches the WAL, so this observes
// cross-process activity that an in-memory tracker would miss. Checkpoint
// truncation also bumps mtime — an acceptable false-busy, never a false-idle.
function isDbIdle(idleMs, cb) {
  fs.stat(dbPath + '-wal', (err, st) => {
    if (err) return cb(true); // no WAL file => no recent writes; fail open
    cb(Date.now() - st.mtimeMs > idleMs);
  });
}

function scheduleDeferredIndexBuild(index = ACTIVITY_INDEX, attempt = 0) {
  // Env overrides exist for tests only (time-compressing a 5-min/1-h schedule);
  // production installs should never set them.
  const RETRY_DELAY_MS = Number(process.env.AGNT_INDEX_GUARD_RETRY_MS) || 5 * 60 * 1000; // re-check every 5 min
  const IDLE_THRESHOLD_MS = Number(process.env.AGNT_INDEX_GUARD_IDLE_MS) || 3 * 60 * 1000; // "quiet" = no writes for 3 min
  const MAX_GATED_ATTEMPTS = Number(process.env.AGNT_INDEX_GUARD_MAX_ATTEMPTS) || 12; // gate on idleness for ~1h, then force

  const timer = setTimeout(() => {
    isDbIdle(IDLE_THRESHOLD_MS, (idle) => {
      if (!idle && attempt < MAX_GATED_ATTEMPTS) {
        return scheduleDeferredIndexBuild(index, attempt + 1);
      }
      if (!idle) {
        console.warn(
          `[migrations] DB never went idle within ~1h — building ${index.name} anyway; writes may stall for a few minutes`
        );
      }
      const t0 = Date.now();
      db.run(index.sql, (err) => {
        if (err) {
          // DDL is transactional: a failed/interrupted build rolls back and the
          // sqlite_master check re-arms this path on next boot. No torn state.
          console.error('[migrations] deferred index build failed (will retry next boot):', err);
        } else {
          console.log(`[migrations] ${index.name} built in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        }
      });
    });
  }, RETRY_DELAY_MS);
  // Maintenance must never be the reason the process won't exit.
  if (typeof timer.unref === 'function') timer.unref();
}

// Function to run migrations
function runMigrations() {
  return runDatabaseMigrations({
    db,
    createIndex,
    ensureGuardedIndex,
    ACTIVITY_INDEX,
    CONTENT_LIST_INDEX,
    CONVERSATION_LOGS_USER_UPDATED_INDEX,
    backfillWorkflowSummaryColumns,
    repairStoredWorkflowShapes,
    scheduleDeferredIndexBuild,
  });
}

/**
 * Backfill denormalized columns from existing workflow_data.
 * Runs once after migration adds new columns.
 */
function backfillWorkflowSummaryColumns() {
  db.all('SELECT id, workflow_data FROM workflows WHERE name IS NULL', (err, rows) => {
    if (err || !rows || rows.length === 0) return;
    console.log(`Backfilling ${rows.length} workflow(s) with summary columns...`);

    rows.forEach((row) => {
      try {
        const data = JSON.parse(row.workflow_data);
        const nodes = Array.isArray(data.nodes) ? data.nodes : [];
        const nodeSummary = JSON.stringify(nodes.map(n => ({
          type: n.type || '',
          icon: n.icon || n.data?.icon || 'custom',
          label: n.text || n.data?.label || n.type || 'Unknown Tool',
        })));

        db.run(
          `UPDATE workflows SET name = ?, description = ?, category = ?, node_summary = ? WHERE id = ?`,
          [data.name || '', data.description || '', data.category || '', nodeSummary, row.id]
        );
      } catch (e) {
        console.error(`Failed to backfill workflow ${row.id}:`, e.message);
      }
    });

    console.log('✓ Workflow summary columns backfilled');
  });
}

/**
 * Rewrite workflows stored in the React-Flow shape (position/data) into the
 * one the canvas and engine read. Every write now normalizes
 * (WorkflowModel), so this only finds rows saved before that; a canonical row
 * never carries "position", so the LIKE keeps the scan to candidates and a
 * second boot finds nothing to do. Never throws: a row it cannot read is
 * left as it was, and logged.
 */
export function repairStoredWorkflowShapes(database = db) {
  database.all(`SELECT id, workflow_data FROM workflows WHERE deleted_at IS NULL AND workflow_data LIKE '%"position"%'`, (err, rows) => {
    if (err) {
      console.error('[workflows] Could not scan for React-Flow-shaped workflows:', err.message);
      return;
    }
    for (const row of rows || []) {
      const fixed = normalizeWorkflowJson(row.workflow_data);
      if (fixed === row.workflow_data) continue;
      database.run('UPDATE workflows SET workflow_data = ? WHERE id = ?', [fixed, row.id], (updateErr) => {
        if (updateErr) console.error(`[workflows] Could not repair the shape of workflow ${row.id}:`, updateErr.message);
        else console.log(`[workflows] Repaired workflow ${row.id}: nodes moved to the shape the canvas reads`);
      });
    }
  });
}

// Ensure tables are created before exporting the database.
//
// PRD-084-R2 §0.2: the workflow child process is forked only after the main
// process has fully initialized the schema (server.js awaits dbReady before
// WorkflowProcessBridge.spawn()), so re-running createTables + ~25 migration
// probes + FTS setup in the child is pure duplicated work and creates a
// startup write-lock race between the two processes. The child is forked
// with AGNT_SKIP_DB_INIT=1 and resolves dbReady immediately; per-connection
// PRAGMAs above still run (they are connection-scoped, not schema work).
//
// Ownership (see dataDirOwnership.js) gates the work that rewrites rows owned
// by "the previous process": the stale-run sweeps below, journal recovery
// (server.js), the scheduler's sweep and the WAL checkpoint. Only the process
// holding the data-dir lock can know the previous process is gone; any other
// importer (a script, a chat-run tool) would be stamping the LIVE app's runs.
//
// Schema init is deliberately NOT gated: createTables() must be queued on the
// connection synchronously, at module evaluation, so every statement issued
// during boot is FIFO-ordered behind the DDL (see connectionGate.js). Waiting
// for the async lock first let early queries overtake CREATE TABLE — caught by
// ConversationLogModel.replaceHistory.test.js as "no such table".
const skipSchemaInit = process.env.AGNT_SKIP_DB_INIT === '1';

const ownershipReady = skipSchemaInit
  ? Promise.resolve({ owner: false, reason: 'AGNT_SKIP_DB_INIT=1' })
  : acquireDataDirOwnership(dbDir, { waitMs: DEFAULT_OWNER_WAIT_MS });

const dbReady = skipSchemaInit
  ? Promise.resolve().then(() => {
      console.log('Database schema init skipped (AGNT_SKIP_DB_INIT=1) — schema owned by parent process');
    })
  : createTables()
  .then(() => {
    console.log('All tables created successfully');
    return runMigrations();
  })
  .then(() => {
    console.log('All migrations completed successfully');
    // Indexes LAST: the schema is only final once migrations have run. See the
    // createIndex() comment — building them any earlier is what took boot down
    // with `no such column: channel_key` on every upgrading install.
    return createIndexes();
  })
  .then(async () => {
    await initializeGoalLifecycleVersions(db);
    await initializeLearningSchema(db);
    await initializeGoalObjectives(db);
    console.log('All indexes ready');
  })
  .then(async () => {
    if (process.env.AGNT_TENANT_SLUG) {
      await initializeTeamOwnership(dbPath);
    }
  })
  .then(async () => {
    // Heal duplicate widget_layouts route pages and make (user_id, route)
    // structurally unique. See widgetLayoutDedupe.js for the full history —
    // a frontend race leaked one orphaned page row per cold start. Non-fatal:
    // a database that can't be deduped is still a usable database.
    try {
      await ensureWidgetLayoutRouteUniqueness(db);
    } catch (error) {
      console.error('widget_layouts dedupe failed (non-fatal):', error.message);
    }
  })
  .then(async () => {
    // Preferences as one row per setting (preferenceSchema.js). Non-fatal: if this fails,
    // preferences are still read from and written to the users.preferences column.
    try {
      const copied = await initializePreferenceSchema(db);
      if (copied) console.log(`✓ Preferences: ${copied} setting(s) brought into user_preferences`);
    } catch (error) {
      console.error('user_preferences setup failed (non-fatal):', error.message);
    }
  })
  .then(async () => {
    // Set up FTS5 search indexes (memory layer) before announcing readiness.
    try {
      await setupFullTextSearch(db);
    } catch (error) {
      console.error('Error setting up full-text search:', error);
    }
  })
  .then(async () => {
    const ownership = await ownershipReady;
    if (!ownership.owner) {
      console.warn(
        `Startup sweeps skipped: another process owns ${dbDir} (${ownership.reason}); its running rows are not stale.`
      );
    } else {
      // Startup stale-run sweep. The orchestrator's finally block can
      // never fire across a process restart, so any agent_executions row still
      // marked 'running' at boot belongs to a process that no longer exists and
      // would otherwise stay 'running' forever. Mark them interrupted so the UI
      // and stats reflect reality. Main process only (the workflow child skips
      // schema init via AGNT_SKIP_DB_INIT=1 and never reaches this chain).
      // NOTE: if AGNT is ever deployed multi-worker against a shared DB, this
      // sweep must be scoped to the booting worker's own runs.
      try {
        const sweptCount = await new Promise((resolve, reject) => {
          db.run(
            `UPDATE agent_executions
               SET status = 'interrupted',
                   end_time = CURRENT_TIMESTAMP,
                   error = 'Run interrupted by app restart'
             WHERE status = 'running'`,
            function (err) {
              if (err) reject(err);
              else resolve(this.changes);
            }
          );
        });
        if (sweptCount > 0) {
          console.log(`Startup sweep: marked ${sweptCount} stale 'running' execution(s) as 'interrupted'`);
        }
      } catch (error) {
        console.error('Startup stale-run sweep failed (non-fatal):', error);
      }

      // Same reasoning for workflow runs. A run open at boot belonged to the
      // previous process — on a hosted instance, usually one the fleet put to
      // sleep. Left open it reads as running forever, and tenant_due_work would
      // count it as work in flight.
      try {
        const sweptRuns = await new Promise((resolve, reject) => {
          db.run(
            // 'stopped', not agent_executions' 'interrupted': it is the terminal
            // status ExecutionModel.update already writes, so the run list and its
            // terminal-status guard know it.
            `UPDATE workflow_executions
               SET status = 'stopped', end_time = CURRENT_TIMESTAMP
             WHERE end_time IS NULL AND status IN ('started', 'running')`,
            function (err) {
              if (err) reject(err);
              else resolve(this.changes);
            }
          );
        });
        if (sweptRuns > 0) {
          console.log(`Startup sweep: marked ${sweptRuns} stale workflow run(s) as 'stopped'`);
        }
      } catch (error) {
        console.error('Startup workflow-run sweep failed (non-fatal):', error);
      }
    }

    // Rebuilt every boot: it spans optional tables. See dueWorkView.js. Non-fatal
    // for the app — but loud, because without it a sleeping instance is never
    // woken for its triggers.
    try {
      const { refreshDueWorkView } = await import('../dueWorkView.js');
      await refreshDueWorkView(db);
    } catch (error) {
      console.error('tenant_due_work view could not be built — hosted wake-for-work is blind:', error);
    }
  })
  .then(async () => {
    console.log('Database initialization complete');
    await runDbPostInitHooks();
  })
  .then(() => {
    // One-time remediation for pre-2026-07 conversation blobs that carry
    // inline base64 images (the frontend used to inline at save time; it no
    // longer does). Extracts images into ImageStorage and rewrites blobs to
    // {{IMAGE_REF}} tokens. Idle-gated and deferred — boot cost is zero —
    // and every row is byte-verified on disk before its blob is touched.
    // Dynamic import: a defect in the backfill module must never break boot.
    // Installs with no legacy blobs scan once, find nothing, and no-op.
    try {
      import('../../services/storage/ConversationImageBackfill.js')
        .then(({ scheduleConversationImageBackfill }) =>
          import('../../utils/shared/ImageStorage.js').then((imageStorage) => {
            scheduleConversationImageBackfill({
              dbAll: (sql, params = []) =>
                new Promise((resolve, reject) => db.all(sql, params, (e, r) => (e ? reject(e) : resolve(r || [])))),
              dbRun: (sql, params = []) =>
                dbRunWithRetry(
                  () =>
                    new Promise((resolve, reject) =>
                      db.run(sql, params, function (e) {
                        if (e) reject(e);
                        else resolve(this.changes);
                      })
                    )
                ),
              saveBase64Image: imageStorage.saveBase64Image,
              findImageFile: imageStorage.findImageFile,
              walPath: dbPath + '-wal',
              backupDir: path.join(dbDir, 'backfill-backups'),
              log: (msg) => console.log(msg),
            });
          })
        )
        .catch((error) => {
          console.error('[migrations] conversation image backfill failed to schedule (non-fatal):', error.message);
        });
    } catch (error) {
      console.error('[migrations] conversation image backfill scheduling error (non-fatal):', error.message);
    }
  })
  .catch((error) => {
    console.error('Error creating tables or running migrations:', error);
    if(process.env.AGNT_TENANT_SLUG)throw error;
  });

/**
 * Run a db operation with automatic retry on SQLITE_BUSY errors.
 * @param {Function} fn - async function that performs the db operation
 * @param {number} maxRetries - maximum number of retries (default 5)
 * @param {number} baseDelay - base delay in ms between retries (default 500)
 * @returns {Promise<*>} - result of the db operation
 */
async function dbRunWithRetry(fn, maxRetries = 5, baseDelay = 500) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const isBusy = error && (
        error.code === 'SQLITE_BUSY' ||
        (error.message && error.message.includes('SQLITE_BUSY'))
      );
      if (isBusy && attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt) + Math.random() * 200;
        console.warn(`[DB Retry] SQLITE_BUSY on attempt ${attempt + 1}/${maxRetries + 1}, retrying in ${Math.round(delay)}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      } else {
        throw error;
      }
    }
  }
}

// PRD-084-R2 §0.4: WAL checkpoint hygiene (main process only — the child
// skips schema init and must not compete for the checkpoint lock). A
// TRUNCATE checkpoint resets the -wal file to zero bytes when no reader
// blocks it; failures are non-fatal and simply retried on the next cycle.
ownershipReady.then((ownership) => {
  if (!ownership.owner) return;
  const runWalCheckpoint = () => {
    db.run('PRAGMA wal_checkpoint(TRUNCATE)', (err) => {
      if (err) console.warn('[DB] WAL checkpoint failed (non-fatal):', err.message);
    });
  };
  dbReady.then(() => runWalCheckpoint(), () => {});
  const walCheckpointTimer = setInterval(runWalCheckpoint, 5 * 60 * 1000);
  if (typeof walCheckpointTimer.unref === 'function') walCheckpointTimer.unref();
});

// dbPath: for bulk jobs (restore, reset) that need their OWN connection, so their transactions
// can never swallow, or be rolled back with, the application's writes on this shared one.
export { registerDbPostInitHook };

export { dbReady, dbRunWithRetry, dbPath, withTransaction, connectionGate };
export default db;
