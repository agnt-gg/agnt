function migratePart1(ctx) {
  const { db, createIndex, ensureGuardedIndex, ACTIVITY_INDEX, CONTENT_LIST_INDEX } = ctx;

      // Migration: normalised shape key for near-duplicate memory detection
      // (2026-07-31). The store had 97,502 rows and exactly 2 byte-identical
      // duplicates, so exact-match dedupe was a no-op while 82.5% of rows were
      // near-identical auto-extracted insights. Deliberately NOT backfilled:
      // the column only has to stop future growth, existing rows are already
      // excluded from prompts by the user-set/auto candidate quotas, and a
      // 97k-row rewrite at startup would be a poor trade for that. Existing
      // rows have NULL here and simply never match a dedupe probe.
      db.run(`ALTER TABLE agent_memory ADD COLUMN content_shape TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding content_shape column to agent_memory:', err);
        }
      });
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_memory_shape
              ON agent_memory(agent_id, memory_type, content_shape)`);

      // Migration: duplicate-sighting census on memories (2026-08-01).
      // A near-duplicate write no longer inserts; it bumps these instead, so
      // "this finding recurred 4,859 times" becomes one row carrying a count
      // rather than 4,859 rows. `last_seen_at` is separate from `updated_at`
      // because updated_at is a relevance SORT KEY — writing it on every
      // sighting would make recording a duplicate silently reorder retrieval.
      db.run(`ALTER TABLE agent_memory ADD COLUMN occurrence_count INTEGER DEFAULT 1`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding occurrence_count column to agent_memory:', err);
        }
      });
      db.run(`ALTER TABLE agent_memory ADD COLUMN last_seen_at TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding last_seen_at column to agent_memory:', err);
        }
      });

      // Migration: durable prompt-prefix state (2026-08-01).
      // The frozen system-prompt sections, tool ordering and eviction
      // watermark lived only in ConversationManager's in-memory Map, so every
      // backend restart re-derived the prefix for every live conversation and
      // the next turn paid the 2.0x cache-WRITE rate instead of the 0.1x read
      // rate. Measured at 69,617 rewritten tokens on one 147k conversation.
      // See services/orchestrator/conversationStateStore.js.
      db.run(`CREATE TABLE IF NOT EXISTS conversation_prompt_state (
        conversation_id TEXT PRIMARY KEY,
        user_id TEXT,
        state TEXT NOT NULL,
        state_hash TEXT,
        updated_at TEXT
      )`);
      // Prune scans by age, never by user.
      createIndex(`CREATE INDEX IF NOT EXISTS idx_conversation_prompt_state_updated
              ON conversation_prompt_state(updated_at)`);

      // Migration: offloaded tool data survives a restart (2026-11-01).
      // {{DATA_REF}} bytes lived only on the in-memory conversation context, so a
      // restart mid-chat lost them while the reference stayed in the history.
      // See services/orchestrator/dataRefStore.js.
      db.run(`CREATE TABLE IF NOT EXISTS conversation_data_refs (
        conversation_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        data_id TEXT NOT NULL,
        content TEXT NOT NULL,
        summary TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, data_id)
      )`);
}

function migratePart2(ctx) {
  const { db, createIndex, ensureGuardedIndex, ACTIVITY_INDEX, CONTENT_LIST_INDEX } = ctx;

      createIndex(`CREATE INDEX IF NOT EXISTS idx_conversation_data_refs_created
              ON conversation_data_refs(created_at)`);

      // Migration: novelty gate in front of insight extraction (2026-08-01).
      // Keyed by the SHAPE of an execution's outcome, so a workflow that keeps
      // succeeding identically extracts once instead of once per run. See
      // services/evolution/ExtractionGate.js.
      db.run(`CREATE TABLE IF NOT EXISTS extraction_gate (
        user_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        signature TEXT NOT NULL,
        occurrence_count INTEGER DEFAULT 1,
        first_seen_at TEXT,
        last_seen_at TEXT,
        last_extracted_at TEXT,
        PRIMARY KEY (user_id, source_type, scope_id, signature)
      )`);

      // Tasks in chat (2026-10-30): a card Annie posts in a conversation and
      // then WAITS on (plan, a draft to check, a routine run, the final
      // review). Private to the person whose conversation it is, like the
      // conversation itself. See services/TaskCheckpoints.js.
      db.run(`CREATE TABLE IF NOT EXISTS chat_checkpoints (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        output_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        task_title TEXT,
        state TEXT NOT NULL DEFAULT 'pending',
        note TEXT,
        team_id TEXT,
        workspace_id TEXT,
        task_id TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_chat_checkpoints_user ON chat_checkpoints(user_id, state, created_at)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_chat_checkpoints_conversation ON chat_checkpoints(conversation_id, created_at)`);

      // Migration: Add current_version_id to workflows table for version control (2026-02-04)
      db.run(`ALTER TABLE workflows ADD COLUMN current_version_id INTEGER`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding current_version_id column to workflows:', err);
        } else if (!err) {
          console.log('✓ Added current_version_id column to workflows table');
        }
      });

      // Migration: Add system_prompt and skills columns to agents table (2026-02-28)
      db.run(`ALTER TABLE agents ADD COLUMN system_prompt TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding system_prompt column to agents:', err);
        } else if (!err) {
          console.log('✓ Added system_prompt column to agents table');
        }
      });
}

function migratePart3(ctx) {
  const { db, createIndex, ensureGuardedIndex, ACTIVITY_INDEX, CONTENT_LIST_INDEX } = ctx;


      db.run(`ALTER TABLE agents ADD COLUMN skills TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding skills column to agents:', err);
        } else if (!err) {
          console.log('✓ Added skills column to agents table');
        }
      });

      // Migration: Add tool_access_mode to agents table (2026-07-18).
      // 'restricted' (default) = assignedTools are the ceiling (plus agent
      // defaults + universal primitives). 'open' = full main-chat dynamic
      // tool surface with assignedTools as always-on pins.
      db.run(`ALTER TABLE agents ADD COLUMN tool_access_mode TEXT DEFAULT 'restricted'`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding tool_access_mode column to agents:', err);
        } else if (!err) {
          console.log('✓ Added tool_access_mode column to agents table');
        }
      });

      // Migration: Per-agent provider-failover chain (2026-07-30, Phase 4).
      // fallback_providers = JSON array of up to 3 { provider, model } tiers;
      // fallback_enabled gates it (0 = off → agent inherits no chain, identical
      // to pre-Phase-4 behavior). Mirrors the users-table columns.
      db.run(`ALTER TABLE agents ADD COLUMN fallback_providers TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding fallback_providers column to agents:', err);
        } else if (!err) {
          console.log('✓ Added fallback_providers column to agents table');
        }
      });

      db.run(`ALTER TABLE agents ADD COLUMN fallback_enabled INTEGER DEFAULT 0`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding fallback_enabled column to agents:', err);
        } else if (!err) {
          console.log('✓ Added fallback_enabled column to agents table');
        }
      });

      // Migration: Add AGI loop columns to goals table (2026-03-04)
      const agiLoopColumns = [
        { name: 'world_state', type: "JSON DEFAULT '{}'" },
        { name: 'current_iteration', type: 'INTEGER DEFAULT 0' },
        { name: 'max_iterations', type: 'INTEGER DEFAULT 50' },
        { name: 'loop_status', type: 'TEXT DEFAULT NULL' },
      ];

      agiLoopColumns.forEach((col) => {
        db.run(`ALTER TABLE goals ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to goals:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to goals table`);
          }
        });
      });

      // Migration: Add deleted_at column to goals for soft-delete (2026-03-10)
      db.run(`ALTER TABLE goals ADD COLUMN deleted_at DATETIME DEFAULT NULL`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding deleted_at column to goals:', err);
        } else if (!err) {
          console.log('✓ Added deleted_at column to goals table');
        }
      });
}

function migratePart4(ctx) {
  const { db, createIndex, ensureGuardedIndex, ACTIVITY_INDEX, CONTENT_LIST_INDEX } = ctx;


      // Migration: Add fallback provider columns to users for automatic
      // cross-provider failover (2026-07-30). fallback_providers holds a JSON
      // array of up to 3 { provider, model } tiers; fallback_enabled gates the
      // whole feature (0 = off, so existing rows behave exactly as before).
      db.run(`ALTER TABLE users ADD COLUMN fallback_providers TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding fallback_providers column to users:', err);
        } else if (!err) {
          console.log('✓ Added fallback_providers column to users table');
        }
      });

      // Migration: what each subscription seat costs per month (PRD-122).
      //
      // AGNT already knows WHICH providers are flat-rate seats
      // (SUBSCRIPTION_PROVIDERS) and what their usage would have cost on a
      // metered API. The one thing it cannot know is what the user actually
      // pays for them — nothing ever asked. Without it the spend panel can say
      // "your seats did $18,463 of metered work" but not what that work cost
      // you, which is the only figure that turns the number into a decision.
      //
      // JSON object keyed by provider: { "claude-code": 200, "openai-codex": 20 }.
      // Entirely optional — NULL means "not told", and every seat figure still
      // renders, just without the comparison.
      db.run(`ALTER TABLE users ADD COLUMN subscription_costs TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding subscription_costs column to users:', err);
        } else if (!err) {
          console.log('✓ Added subscription_costs column to users table');
        }
      });

      db.run(`ALTER TABLE users ADD COLUMN fallback_enabled INTEGER DEFAULT 0`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding fallback_enabled column to users:', err);
        } else if (!err) {
          console.log('✓ Added fallback_enabled column to users table');
        }
      });

      // Migration: Dynamic provider routing (2026-08-14).
      //
      // routing_mode is the account-wide switch ('static' | 'dynamic') and
      // DEFAULTS TO STATIC, so every existing row keeps today's behaviour and
      // the feature is strictly opt-in. routing_policy holds {"mode":"..."} —
      // the cost/quality dial, JSON so a second knob does not need a third
      // column. agents.routing_mode lets one agent opt in independently of the
      // account. fallback_providers/fallback_enabled are untouched: they remain
      // the static path AND the instant rollback.
      const routingColumns = [
        { table: 'users', name: 'routing_mode', type: `TEXT DEFAULT 'static'` },
        { table: 'users', name: 'routing_policy', type: 'TEXT' },
        { table: 'agents', name: 'routing_mode', type: 'TEXT' },
      ];
      routingColumns.forEach((col) => {
        db.run(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to ${col.table}:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to ${col.table} table`);
          }
        });
      });

      // Migration: multi-node execution (2026-08-19).
      //
      // `tasks` is already a job queue in everything but name — it has status,
      // order_index and dependencies — with exactly one thing missing: no way
      // to say WHICH process is doing a row. One process needed no such column;
      // two do, and without it both run the same task.
      //
      // claimed_by + claim_expires_at are a LEASE, not a lock. The distinction
      // is the whole design: a lock held by a process that dies is held
      // forever and needs an external reaper to break it, whereas a lease that
      // is not renewed simply stops being valid. A crashed node therefore needs
      // no heartbeat protocol, no liveness detector and no operator — its tasks
      // become claimable again by the passage of time alone. Deliberately
      // INTEGER epoch-millis rather than a DATETIME string, because the value
      // is only ever compared against Date.now() and lexicographic comparison
      // of ISO strings is a trap waiting for the first timezone-suffixed row.
      //
      // attempt_count exists so a task that kills its claimant cannot be
      // retried forever by the rest of the fleet. Reclaiming an expired lease
      // is indistinguishable from a first attempt without it: a task that
      // reliably crashes whoever picks it up would circulate through every
      // node, each one dying, permanently. The counter makes that terminal
      // rather than infinite.
      //
      // node_id on the two ledger tables answers "where was this actually
      // spent". It is NULL on every existing row and on every backfill, never
      // 0 or 'local' — the same NULL-not-zero rule the ledger already lives by
      // (see services/execution/LedgerRecorder.js). A historical row genuinely
      // has no node attribution, and inventing one would make the fleet
      // breakdown quietly wrong instead of visibly incomplete.
      //
      // Every column is additive and nullable, so code that predates this
      // migration keeps working unchanged and a downgrade needs no data
      // migration at all.
      const clusterColumns = [
        { table: 'tasks', name: 'claimed_by', type: 'TEXT' },
        { table: 'tasks', name: 'claim_expires_at', type: 'INTEGER' },
        { table: 'tasks', name: 'attempt_count', type: 'INTEGER DEFAULT 0' },
        { table: 'llm_calls', name: 'node_id', type: 'TEXT' },
        { table: 'agent_executions', name: 'node_id', type: 'TEXT' },
      ];
      clusterColumns.forEach((col) => {
        db.run(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to ${col.table}:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to ${col.table} table`);
          }
        });
      });
}

function migratePart5(ctx) {
  const { db, createIndex, ensureGuardedIndex, ACTIVITY_INDEX, CONTENT_LIST_INDEX } = ctx;


      // Migration: a task's plan (2026-11-19). A scheduled run starts every task
      // from its plan, so a re-plan inside one run (which rewrites title and
      // description) never becomes the next run's task. NULL until recorded;
      // see TaskModel.recordPlan.
      ['plan_title', 'plan_description'].forEach((name) => {
        db.run(`ALTER TABLE tasks ADD COLUMN ${name} TEXT`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${name} column to tasks:`, err);
          } else if (!err) {
            console.log(`✓ Added ${name} column to tasks table`);
          }
        });
      });

      // The claim query's covering index: find the next claimable task without
      // scanning every task ever created. Registered through createIndex() —
      // NOT db.run — because it names claim_expires_at, a column that arrives
      // in the migration directly above. Building it inline here would work on
      // a fresh database and throw `no such column` on every upgrading install,
      // which is the exact defect schemaOrder.test.js exists to prevent.
      createIndex(`CREATE INDEX IF NOT EXISTS idx_tasks_claimable ON tasks(status, claim_expires_at)`);


      // Migration: Add deleted_at column to agents and workflows for soft-delete (2026-04-12)
      // Preserves execution history (agent_executions, workflow_executions, tasks, etc.)
      // which have FK references that would otherwise block hard deletes.
      ['agents', 'workflows'].forEach((table) => {
        db.run(`ALTER TABLE ${table} ADD COLUMN deleted_at DATETIME DEFAULT NULL`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding deleted_at column to ${table}:`, err);
          } else if (!err) {
            console.log(`✓ Added deleted_at column to ${table} table`);
          }
        });
      });

      // Migration: Add token usage columns to execution tables (2026-03-11)
      const tokenColumns = [
        { table: 'agent_executions', name: 'input_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'agent_executions', name: 'output_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'agent_executions', name: 'total_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'agent_executions', name: 'estimated_cost', type: 'REAL DEFAULT 0' },
        { table: 'agent_executions', name: 'cache_read_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'agent_executions', name: 'cache_creation_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'agent_tool_executions', name: 'input_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'agent_tool_executions', name: 'output_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'agent_tool_executions', name: 'cache_read_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'agent_tool_executions', name: 'cache_creation_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'node_executions', name: 'input_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'node_executions', name: 'output_tokens', type: 'INTEGER DEFAULT 0' },
      ];

      tokenColumns.forEach((col) => {
        db.run(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to ${col.table}:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to ${col.table} table`);
          }
        });
      });

      // Migration: run-tree columns on agent_executions (PRD-122, 2026-08-01)
      //
      // Without a parent pointer a nested run is indistinguishable from a
      // user-initiated one, so "what did this run spawn, and what did the whole
      // tree cost?" was not answerable by any query — the edge was never
      // stored.
      //
      // root_execution_id is denormalised deliberately. Subtree cost is the
      // most frequent query the run tree and the spend HUD will issue, and a
      // recursive CTE on every render is a cost AGNT does not need to pay. It
      // is written once at insert (root = parent ? parent.root : self.id) and
      // never updated, so it cannot drift out of agreement with the parent
      // chain.
      const runTreeColumns = [
        { table: 'agent_executions', name: 'parent_execution_id', type: 'TEXT' },
        { table: 'agent_executions', name: 'root_execution_id', type: 'TEXT' },
        { table: 'agent_executions', name: 'origin', type: "TEXT DEFAULT 'chat'" },
      ];

      runTreeColumns.forEach((col) => {
        db.run(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to ${col.table}:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to ${col.table} table`);
          }
        });
      });
}

function migratePart6(ctx) {
  const { db, createIndex, ensureGuardedIndex, ACTIVITY_INDEX, CONTENT_LIST_INDEX, scheduleDeferredIndexBuild } = ctx;


      // Was `db.run(..., () => {})` — an empty callback, which is the other
      // way to lose a schema failure: not fatal, just invisible. createIndex()
      // logs it.
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_executions_root ON agent_executions(root_execution_id)`);

      // One-time cache invalidation for the usage rollup (PRD-122).
      //
      // daily_usage_stats is a derived cache of _computeActivityRaw, and that
      // query used to hard-code `0 as estimated_cost` for every workflow day.
      // Rows computed under the old query would keep reporting zero forever,
      // because only "yesterday" carries a freshness window — older days are
      // cached permanently.
      //
      // The predicate is deliberately `computed_at < <now>` rather than an
      // unqualified delete: the rows that need invalidating are exactly those
      // computed by the PREVIOUS version of the query, and this migration body
      // runs once (marker-guarded). Rows written afterwards come from the
      // corrected query and must survive. Nothing is lost either way — it is a
      // cache, and the recompute is the same query the dashboard runs anyway.
      db.run(
        `CREATE TABLE IF NOT EXISTS schema_markers (
          marker TEXT PRIMARY KEY,
          applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
        () => {
          db.get(
            `SELECT marker FROM schema_markers WHERE marker = ?`,
            ['prd122_usage_rollup_reset'],
            (markerErr, markerRow) => {
              if (markerErr || markerRow) return; // already applied, or cannot tell — leave it alone
              const cutoff = new Date().toISOString().replace('T', ' ').slice(0, 19);
              db.run(
                `DELETE FROM daily_usage_stats WHERE computed_at <= ?`,
                [cutoff],
                (delErr) => {
                  if (delErr) {
                    // Status quo (stale cache persists); self-heals next boot.
                    console.error('[migrations] usage rollup reset failed:', delErr);
                    return;
                  }
                  db.run(`INSERT OR IGNORE INTO schema_markers (marker) VALUES (?)`, [
                    'prd122_usage_rollup_reset',
                  ]);
                  console.log('✓ Reset stale daily_usage_stats so workflow spend recomputes (PRD-122)');
                }
              );
            }
          );
        }
      );

      // Migration: Covering index for the activity chart's token aggregation (2026-07-03).
      // Contains every column the /executions/activity inner subquery touches, so
      // SQLite serves it index-only and never reads node_executions table rows —
      // which matters because those rows carry multi-MB input/output JSON blobs in
      // overflow-page chains that must be walked just to reach the trailing token
      // columns. Must run AFTER the token-column migration above: the base CREATE
      // TABLE does not include input_tokens/output_tokens on fresh installs.
      // (db.run calls are serialized per connection, so submission order holds.)
      //
      // GUARDED: see ACTIVITY_INDEX above. Small tables build inline; large
      // tables defer to an idle window instead of stalling writers at boot.
      db.get(
        `SELECT name FROM sqlite_master WHERE type='index' AND name = ?`,
        [ACTIVITY_INDEX.name],
        (idxErr, idxRow) => {
          if (idxErr) {
            // Status quo (no index this boot); self-heals on next boot.
            console.error('[migrations] activity index existence check failed:', idxErr);
            return;
          }
          if (idxRow) return; // already built — permanent no-op (the common case)

          // MAX(rowid) is O(1) (one b-tree descent); COUNT(*) would scan an
          // index. Overestimates after deletes — fine for a threshold heuristic.
          db.get(`SELECT MAX(rowid) AS approxRows FROM node_executions`, (cntErr, r) => {
            if (cntErr) {
              console.error('[migrations] activity index row estimate failed:', cntErr);
              return;
            }
            const approxRows = (r && r.approxRows) || 0;
            if (approxRows < ACTIVITY_INDEX.bigTableRows) {
              db.run(ACTIVITY_INDEX.sql, (err) => {
                if (err) {
                  console.error('Error creating idx_node_executions_exec_tokens:', err);
                }
              });
            } else {
              console.warn(
                `[migrations] node_executions has ~${approxRows.toLocaleString()} rows — ` +
                  `deferring ${ACTIVITY_INDEX.name} build to an idle window (activity chart ` +
                  `uses the slower un-indexed path until then)`
              );
              scheduleDeferredIndexBuild();
            }
          });
        }
      );

      // Migration: Add token usage columns to evaluation tables (2026-03-11)
      const evalTokenColumns = [
        { table: 'goal_evaluations', name: 'input_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'goal_evaluations', name: 'output_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'goal_evaluations', name: 'total_tokens', type: 'INTEGER DEFAULT 0' },
        { table: 'goal_evaluations', name: 'estimated_cost', type: 'REAL DEFAULT 0' },
      ];

      evalTokenColumns.forEach((col) => {
        db.run(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to ${col.table}:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to ${col.table} table`);
          }
        });
      });
}

function migratePart7(ctx) {
  const { db, createIndex, ensureGuardedIndex, ACTIVITY_INDEX, CONTENT_LIST_INDEX } = ctx;


      // Migration: Add user_id to widget_layouts for per-user page isolation (2026-03-05)
      db.run(`ALTER TABLE widget_layouts ADD COLUMN user_id TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding user_id column to widget_layouts:', err);
        } else if (!err) {
          console.log('✓ Added user_id column to widget_layouts table');
          // Backfill: assign existing layouts to the first user (owner of the system)
          db.get('SELECT id FROM users ORDER BY created_at ASC LIMIT 1', (err, row) => {
            if (!err && row) {
              db.run('UPDATE widget_layouts SET user_id = ? WHERE user_id IS NULL', [row.id], (err) => {
                if (!err) console.log('✓ Backfilled widget_layouts with default user_id');
              });
            }
          });
        }
      });

      // Migration: Add insight_version column to agents for evolution tracking (2026-03-12)
      db.run(`ALTER TABLE agents ADD COLUMN insight_version INTEGER DEFAULT 0`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding insight_version column to agents:', err);
        } else if (!err) {
          console.log('✓ Added insight_version column to agents table');
        }
      });

      // Migration: Add evaluation_score column to goal_iterations for AGI loop tracking (2026-03-12)
      const goalIterationColumns = [
        { name: 'evaluation_score', type: 'REAL' },
        { name: 'evaluation_passed', type: 'INTEGER DEFAULT 0' },
        { name: 'world_state_snapshot', type: 'JSON' },
        { name: 'task_snapshot', type: 'JSON' },
        { name: 'replanned_tasks', type: 'JSON' },
        { name: 'git_commit_hash', type: 'TEXT' },
        { name: 'duration_ms', type: 'INTEGER' },
        // GoalIterationModel.create writes the legacy 'state' column (NOT NULL
        // in older databases). Databases created from the table above lacked
        // it, so every iteration insert failed and goals recorded no history.
        { name: 'state', type: 'TEXT' },
      ];
      goalIterationColumns.forEach(col => {
        db.run(`ALTER TABLE goal_iterations ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to goal_iterations:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to goal_iterations table`);
          }
        });
      });

      // Migration: Add parent_id column to groups for nested groups (2026-04-06)
      db.run(`ALTER TABLE groups ADD COLUMN parent_id TEXT REFERENCES groups(id) ON DELETE CASCADE`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding parent_id column to groups:', err);
        } else if (!err) {
          console.log('✓ Added parent_id column to groups table');
        }
      });

      // Migration: Add group_id column to content_outputs for group organization (2026-04-06)
      db.run(`ALTER TABLE content_outputs ADD COLUMN group_id TEXT REFERENCES groups(id) ON DELETE SET NULL`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding group_id column to content_outputs:', err);
        } else if (!err) {
          console.log('✓ Added group_id column to content_outputs table');
        }
      });

      // Migration: Add last_read_at column to content_outputs for server-side
      // cross-device unread tracking (2026-08-04). Unread is DERIVED, not
      // stored: a conversation is unread iff it HAS a watermark and a later
      // change has overtaken it (updated_at > last_read_at).
      //
      // NO BACKFILL. This migration originally ran
      //   UPDATE content_outputs SET last_read_at = updated_at
      // once, on the run that added the column, so that no pre-existing
      // conversation would retroactively count as unread. That was a trap in
      // three ways and it fired:
      //
      //   1. It is a single fire-and-forget write across every conversation
      //      the user has ever had — ~780MB of `content` on a real install,
      //      rewritten row by row. Slow, and interruptible by quitting the app.
      //   2. It only runs in the `!err` branch, i.e. exactly once ever. There
      //      is no second chance and nothing checks the outcome.
      //   3. Its failure mode is not "a few rows look odd" — it is that EVERY
      //      conversation in history becomes unread, because the old predicate
      //      read a missing watermark as "needs your attention". Observed on a
      //      live install: 1624 of 1649 conversations in the triage rail.
      //
      // Correctness now comes from the predicate instead of from a write: a
      // NULL watermark means "no evidence of anything unseen", so legacy rows
      // are quiet by construction, and each one acquires a real watermark the
      // first time it is saved (ContentOutputModel.createOrUpdate) or opened.
      // Idempotent, incremental, and it cannot half-apply.
      db.run(`ALTER TABLE content_outputs ADD COLUMN last_read_at DATETIME`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding last_read_at column to content_outputs:', err);
        } else if (!err) {
          console.log('✓ Added last_read_at column to content_outputs table');
        }
      });
}

function migratePart8(ctx) {
  const { db, createIndex, ensureGuardedIndex, ACTIVITY_INDEX, CONTENT_LIST_INDEX } = ctx;


      // Migration: Add channel_key column to content_outputs (2026-08-05).
      //
      // WHO OWNS THIS ROW. NULL means the main chat list owns it: it is one of
      // the user's conversations and belongs in the sidebar. Non-NULL means it
      // belongs to a chat channel embedded somewhere else in the app
      // ('workspace:<id>', 'artifact:<id>', 'widget:<id>', ...), and the
      // sidebar must not list it.
      //
      // Needed because durable transcripts for those embedded chats landed in
      // the same table with content_type 'conversation' — and the sidebar
      // query has NO type filter at all, it lists every row a user owns. So
      // every workspace chat appeared in the main conversation list. Scope is
      // not a property of the CONTENT (they are all conversations), so it
      // could not be expressed by content_type; it is a property of who the
      // row belongs to, which is what this column says.
      //
      // NO BACKFILL, and none is possible here: which rows are channel-scoped
      // is knowledge only the client holds (it owns the channel -> conversation
      // map). Existing rows are repaired by chatUnified's one-time
      // reclaimChannelScopes sweep, and every save from a channel carries its
      // channelKey from now on. A NULL column therefore degrades to exactly
      // the old behaviour rather than to a wrong answer.
      db.run(`ALTER TABLE content_outputs ADD COLUMN channel_key TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding channel_key column to content_outputs:', err);
        } else if (!err) {
          console.log('✓ Added channel_key column to content_outputs table');
        }
      });

      // Migration: Add title_source column to content_outputs.
      //
      // WHO NAMED THIS CONVERSATION, ranked: 'user' = 'system' > 'auto' >
      // 'derived' (NULL reads as 'derived'). Every writer goes through one
      // full-row upsert that used to assign title unconditionally, so a
      // client autosave carrying its first-message title silently overwrote
      // anything better. The rank is enforced IN that upsert
      // (ContentOutputModel.createOrUpdate), so no writer — client, turn-end
      // mirror, recovery — can downgrade a title, and the auto-titler can
      // never touch a name the user chose.
      //
      // NO BACKFILL: every existing title is either first-message-derived or
      // a user rename, and the two are indistinguishable after the fact.
      // NULL (derived) is the safe reading for the titler only because it
      // generates a title just once, after a conversation's first exchange —
      // existing conversations are past that point and are left alone.
      db.run(`ALTER TABLE content_outputs ADD COLUMN title_source TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding title_source column to content_outputs:', err);
        } else if (!err) {
          console.log('✓ Added title_source column to content_outputs table');
        }
      });

      // Migration: Add archived_at column to content_outputs for the
      // conversation done/archive lifecycle (2026-08-04). NULL = live;
      // non-NULL = archived out of the main sidebar list (still searchable,
      // never counts as unread). Deliberately does not touch updated_at so
      // unarchiving restores the conversation's original sort position.
      db.run(`ALTER TABLE content_outputs ADD COLUMN archived_at DATETIME`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding archived_at column to content_outputs:', err);
        } else if (!err) {
          console.log('✓ Added archived_at column to content_outputs table');
        }
      });

      // Migration: Add participants column to content_outputs (2026-08-31).
      //
      // WHO IS IN THIS CONVERSATION — a compact JSON array of [{id, name}] for
      // every AGENT that has spoken, so the sidebar can show their avatars
      // without reading the transcript. It cannot read the transcript: the
      // list query excludes `content` on purpose, because rows average ~0.5MB.
      //
      // Derived server-side at save time by utils/transcriptParticipants.js,
      // from the same JSON.parse the truncation guard already performs. Annie
      // is never listed (the orchestrator is in every conversation by
      // definition, and the UI paints her first regardless) and icons are
      // never stored (they are data-URLs up to ~233KB, resolved live from the
      // agents store by id).
      //
      // NULL means "no agents, or not yet derived" — both of which render as
      // Annie alone, which is the correct answer for the overwhelming majority
      // of existing rows. So there is NO BACKFILL and none is wanted: a mass
      // migration would have to parse every stored transcript, and the column
      // fills itself on each conversation's next save.
      db.run(`ALTER TABLE content_outputs ADD COLUMN participants TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding participants column to content_outputs:', err);
        } else if (!err) {
          console.log('✓ Added participants column to content_outputs table');
        }
      });
      db.run(`ALTER TABLE content_outputs ADD COLUMN content_hash TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding content_hash column to content_outputs:', err);
        } else if (!err) {
          console.log('✓ Added content_hash column to content_outputs table');
        }
      });
      // After every list column exists (participants is the last). Queued on
      // this connection, so it runs after the ALTERs above.
      ensureGuardedIndex(CONTENT_LIST_INDEX, 'content_outputs');

      // Migration: Add custom_instructions column to users for orchestrator system prompt additions (2026-04-20)
      db.run(`ALTER TABLE users ADD COLUMN custom_instructions TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding custom_instructions column to users:', err);
        } else if (!err) {
          console.log('✓ Added custom_instructions column to users table');
        }
      });
}

function migratePart9(ctx) {
  const {
    db,
    createIndex,
    ensureGuardedIndex,
    ACTIVITY_INDEX,
    CONTENT_LIST_INDEX,
    CONVERSATION_LOGS_USER_UPDATED_INDEX,
  } = ctx;


      // Migration: Add async_tools_enabled column to users for the chat-side
      // capability toggle (2026-05-04). Defaults to 0 (off) — async tool
      // execution is currently an experimental capability and users opt in
      // via Settings → AI Provider → "Async tool execution".
      db.run(`ALTER TABLE users ADD COLUMN async_tools_enabled INTEGER DEFAULT 0`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding async_tools_enabled column to users:', err);
        } else if (!err) {
          console.log('✓ Added async_tools_enabled column to users table');
        }
      });

      // Migration: Add tool_output_cap column to users — user-tunable hard cap
      // on tool result size returned to the LLM. Backs the "Tool output limit"
      // control on Settings → AI Provider. Default 100000 chars (~28k tokens)
      // matches the prior hardcoded MAX_TOOL_RESULT_CHARS in OrchestratorService.
      db.run(`ALTER TABLE users ADD COLUMN tool_output_cap INTEGER DEFAULT 100000`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding tool_output_cap column to users:', err);
        } else if (!err) {
          console.log('✓ Added tool_output_cap column to users table');
        }
      });

      // Migration: Add max_tool_rounds column to users — user-tunable cap on
      // the number of tool execution rounds per chat turn. Overrides the
      // per-surface defaults in chatConfigs.js (orchestrator/agent/tool/widget/
      // goal default 100; workflow/artifact default 25). Default 100 matches
      // the highest historical surface cap, so existing users see no change.
      db.run(`ALTER TABLE users ADD COLUMN max_tool_rounds INTEGER DEFAULT 100`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding max_tool_rounds column to users:', err);
        } else if (!err) {
          console.log('✓ Added max_tool_rounds column to users table');
        }
      });

      // Migration: Add preferences column to users — cross-device UI
      // preferences (theme, font, panel geometry) as a single JSON blob
      // (2026-08-06). A blob rather than a column per setting because these
      // are presentation keys with no query, index or constraint against
      // them: a column each would mean a schema migration every time someone
      // adds a toggle, for no gain the blob does not already provide.
      //
      // Structure and validation live in src/utils/userPreferences.js. NULL
      // (every existing row) is the documented empty state and reads back as
      // "no stored preferences", so upgrading installs keep whatever their
      // browsers already have in localStorage.
      db.run(`ALTER TABLE users ADD COLUMN preferences TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding preferences column to users:', err);
        } else if (!err) {
          console.log('✓ Added preferences column to users table');
        }
      });

      ensureGuardedIndex(CONVERSATION_LOGS_USER_UPDATED_INDEX, 'conversation_logs');
}

function migrateSummaryColumns(ctx, resolve) {
  const { db, backfillWorkflowSummaryColumns, repairStoredWorkflowShapes } = ctx;


      // Migration: Add denormalized metadata columns to workflows for fast summary queries (2026-02-26)
      // These columns avoid parsing the full workflow_data JSON blob for list/summary views
      const summaryColumns = [
        { name: 'name', type: 'TEXT' },
        { name: 'description', type: 'TEXT' },
        { name: 'category', type: 'TEXT' },
        { name: 'node_summary', type: 'TEXT' },  // JSON array of {type, icon, label}
      ];

      // PRD-091: Layer 4 (Autonomy Router) — insight routing decisions
      const autonomyInsightColumns = [
        { name: 'autonomy_decision', type: 'TEXT' },
        { name: 'autonomy_reason', type: 'TEXT' },
        { name: 'blast_radius', type: 'REAL' },
        { name: 'gate_delta', type: 'REAL' },
        { name: 'gated_at', type: 'DATETIME' },
        { name: 'escalated_at', type: 'DATETIME' },
      ];
      autonomyInsightColumns.forEach((col) => {
        db.run(`ALTER TABLE insights ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to insights:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to insights table`);
          }
        });
      });

      let columnsAdded = 0;
      summaryColumns.forEach((col, i) => {
        db.run(`ALTER TABLE workflows ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to workflows:`, err);
          } else if (!err) {
            columnsAdded++;
            console.log(`✓ Added ${col.name} column to workflows table`);
          }

          // After last column, always attempt backfill for rows with NULL name
          // (handles both fresh migrations and DBs where columns existed but were never populated)
          if (i === summaryColumns.length - 1) {
            backfillWorkflowSummaryColumns();
            repairStoredWorkflowShapes();

            // PRD-057: Origin-tracking on existing ecosystem tables (2026-05-06)
            // The `installed_plugin_assets` table itself is created in
            // createTables() so it's guaranteed present before any code path
            // queries it.
            const ecosystemTables = ['agents', 'workflows', 'skills', 'widget_definitions'];
            ecosystemTables.forEach((table) => {
              db.run(`ALTER TABLE ${table} ADD COLUMN source_plugin TEXT`, (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                  console.error(`Error adding source_plugin column to ${table}:`, err);
                } else if (!err) {
                  console.log(`✓ Added source_plugin column to ${table} table`);
                }
              });
              db.run(`ALTER TABLE ${table} ADD COLUMN is_user_modified INTEGER NOT NULL DEFAULT 0`, (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                  console.error(`Error adding is_user_modified column to ${table}:`, err);
                } else if (!err) {
                  console.log(`✓ Added is_user_modified column to ${table} table`);
                }
              });
            });

            resolve();
          }
        });
      });
}

export function runDatabaseMigrations(ctx) {
  const { db } = ctx;
  return new Promise((resolve) => {
    db.serialize(() => {
      migratePart1(ctx);
      migratePart2(ctx);
      migratePart3(ctx);
      migratePart4(ctx);
      migratePart5(ctx);
      migratePart6(ctx);
      migratePart7(ctx);
      migratePart8(ctx);
      migratePart9(ctx);
      migrateSummaryColumns(ctx, resolve);
    });
  });
}
