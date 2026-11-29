function defineCoreTablesPart1(db, createIndex) {

      db.run(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE,
        name TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        credits INTEGER DEFAULT 0,
        default_provider TEXT,
        default_model TEXT,
        custom_instructions TEXT,
        async_tools_enabled INTEGER DEFAULT 0,
        tool_output_cap INTEGER DEFAULT 100000,
        max_tool_rounds INTEGER DEFAULT 100,
        fallback_providers TEXT,
        fallback_enabled INTEGER DEFAULT 0,
        subscription_costs TEXT,
        preferences TEXT
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL,
        amount INTEGER NOT NULL,
        description TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL,
        icon TEXT,
        category TEXT,
        tools TEXT,
        workflows TEXT,
        provider TEXT,
        model TEXT,
        created_by TEXT NOT NULL,
        last_active DATETIME,
        success_rate REAL,
        fallback_providers TEXT,
        fallback_enabled INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (created_by) REFERENCES users(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS agent_resources (
        agent_id TEXT PRIMARY KEY,
        credit_limit INTEGER NOT NULL,
        credits_used INTEGER DEFAULT 0,
        reset_period TEXT,
        last_reset DATETIME,
        FOREIGN KEY (agent_id) REFERENCES agents(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS agent_workflows (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        FOREIGN KEY (agent_id) REFERENCES agents(id),
        FOREIGN KEY (workflow_id) REFERENCES workflows(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS tools (
        id TEXT PRIMARY KEY,
        base TEXT NOT NULL DEFAULT 'AI',
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        type TEXT NOT NULL,
        icon TEXT NOT NULL,
        description TEXT NOT NULL,
        config JSON,
        code TEXT,
        parameters TEXT NOT NULL,
        outputs TEXT NOT NULL,
        created_by TEXT NOT NULL,
        is_shareable INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (created_by) REFERENCES users(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        workflow_data TEXT NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT DEFAULT 'stopped',
        is_shareable INTEGER DEFAULT 0,
        current_version_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      // Index for faster workflow queries by user_id
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflows_user_id ON workflows(user_id)`);
      // Composite index for status-filtered queries (active workflows panel)
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflows_user_status ON workflows(user_id, status)`);

      // Workflow version history table
      db.run(`CREATE TABLE IF NOT EXISTS workflow_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id TEXT NOT NULL,
        version_number INTEGER NOT NULL,
        workflow_state TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_by TEXT DEFAULT 'system',
        change_type TEXT DEFAULT 'auto',
        change_summary TEXT,
        tool_calls TEXT,
        parent_version_id INTEGER,
        is_checkpoint INTEGER DEFAULT 0,
        is_compressed INTEGER DEFAULT 0,
        FOREIGN KEY (workflow_id) REFERENCES workflows(id) ON DELETE CASCADE,
        FOREIGN KEY (parent_version_id) REFERENCES workflow_versions(id) ON DELETE SET NULL
      )`);

      // Indexes for workflow versions
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflow_versions_workflow_id ON workflow_versions(workflow_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflow_versions_created_at ON workflow_versions(created_at)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflow_versions_checkpoint ON workflow_versions(is_checkpoint)`);

      // Groups for organizing conversations
      db.run(`CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        color TEXT DEFAULT '#6366f1',
        sort_order INTEGER DEFAULT 0,
        parent_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id),
        FOREIGN KEY (parent_id) REFERENCES groups(id) ON DELETE CASCADE
      )`);
}

function defineCoreTablesPart2(db, createIndex) {


      createIndex(`CREATE INDEX IF NOT EXISTS idx_groups_user_id ON groups(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_groups_parent_id ON groups(parent_id)`);

      db.run(`CREATE TABLE IF NOT EXISTS content_outputs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        workflow_id TEXT,
        tool_id TEXT,
        content TEXT NOT NULL,
        content_type TEXT DEFAULT 'html',
        conversation_id TEXT,
        title TEXT,
        title_source TEXT,
        is_shareable INTEGER DEFAULT 0,
        group_id TEXT,
        last_read_at DATETIME,
        archived_at DATETIME,
        channel_key TEXT,
        participants TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id),
        FOREIGN KEY (workflow_id) REFERENCES workflows(id),
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE SET NULL
      )`);

      // Index for faster content_outputs queries by user_id, sorted by updated_at
      createIndex(`CREATE INDEX IF NOT EXISTS idx_content_outputs_user_id ON content_outputs(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_content_outputs_user_updated ON content_outputs(user_id, updated_at DESC)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_content_outputs_group_id ON content_outputs(group_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_content_outputs_channel ON content_outputs(user_id, channel_key)`);
      // Saving a chat transcript now looks the conversation up by id to decide
      // whether it already has a row (RunService.saveOrUpdateContentOutput),
      // and that runs on every ~3s autosave of every streaming conversation.
      // Unindexed, each one is a full scan of a table whose rows average ~0.5MB
      // — and the lookup orders by LENGTH(content), so the scan would read
      // those blobs too. With this index it touches only the handful of rows
      // that share the conversation.
      createIndex(`CREATE INDEX IF NOT EXISTS idx_content_outputs_conversation ON content_outputs(user_id, conversation_id)`);

      // The Main chat and the sub-chats it delegates to (2026-10-01).
      //
      // A side table, NOT columns on content_outputs: every list column must
      // also live in idx_content_outputs_list (see CONTENT_LIST_INDEX), and an
      // existing install never rebuilds that index — CREATE INDEX IF NOT EXISTS
      // is a no-op on the old shape — so a new list column would silently send
      // the sidebar back to reading every transcript blob.
      //
      // role 'main': the one conversation a user always lands in. The partial
      //   unique index makes "one per user" a database invariant.
      // role 'sub':  a conversation started by start_chat; parent_output_id is
      //   the row that started it (a stable row id, so clearing the Main chat —
      //   which mints a new conversation_id — keeps its sub-chats linked).
      db.run(`CREATE TABLE IF NOT EXISTS conversation_roles (
        output_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('main', 'sub')),
        parent_output_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (output_id) REFERENCES content_outputs(id) ON DELETE CASCADE
      )`);
      createIndex(`CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_roles_one_main ON conversation_roles(user_id) WHERE role = 'main'`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_conversation_roles_user ON conversation_roles(user_id, role)`);
      // Where a sub-chat's work is: running -> done -> reported (or
      // interrupted / expired). In the database, not memory, so a worker that
      // was running or unreported when the app stopped is still reported to
      // its parent after a restart (subChatReports.recoverSubChatReports).
      // NULL on main rows and on sub-chats from before this column existed.
      db.run(`ALTER TABLE conversation_roles ADD COLUMN task_state TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('conversation_roles.task_state migration failed:', err.message);
        }
      });

      db.run(
        `CREATE TABLE IF NOT EXISTS user_data (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        table_name TEXT NOT NULL,
        data JSON NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`
      );

      db.run(`CREATE TABLE IF NOT EXISTS workflow_executions (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        workflow_name TEXT,
        user_id TEXT NOT NULL,
        start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
        end_time DATETIME,
        status TEXT NOT NULL,
        log TEXT,
        credits_used REAL DEFAULT 0,
        FOREIGN KEY (workflow_id) REFERENCES workflows(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      // Index for faster workflow execution queries
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflow_executions_user_id ON workflow_executions(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflow_executions_user_status ON workflow_executions(user_id, status)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflow_executions_workflow_id ON workflow_executions(workflow_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_workflow_executions_user_start ON workflow_executions(user_id, start_time)`);

      db.run(`CREATE TABLE IF NOT EXISTS node_executions (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
        end_time DATETIME,
        status TEXT NOT NULL,
        input JSON,
        output JSON,
        error TEXT,
        credits_used REAL DEFAULT 0,
        FOREIGN KEY (execution_id) REFERENCES workflow_executions(id)
      )`);      // Index for faster node execution lookups by execution_id (CRITICAL for run details)
      createIndex(`CREATE INDEX IF NOT EXISTS idx_node_executions_execution_id ON node_executions(execution_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_node_executions_execution_status ON node_executions(execution_id, status)`);
}

function defineCoreTablesPart3(db, createIndex) {


      // Daily activity rollup for the dashboard's Automation Activity chart.
      // One row per (user_id, local date) with pre-aggregated credits/tokens/cost.
      // Finished days are immutable, so each is computed at most once from the
      // raw execution tables (lazily, by ExecutionModel._getActivityViaRollup)
      // and then served from here — O(days in window) per chart request instead
      // of O(entire execution history).
      db.run(`CREATE TABLE IF NOT EXISTS daily_usage_stats (
        user_id TEXT NOT NULL,
        date TEXT NOT NULL,
        credits_used REAL DEFAULT 0,
        total_tokens INTEGER DEFAULT 0,
        estimated_cost REAL DEFAULT 0,
        computed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, date)
      )`);

      // Goal system tables - extending existing architecture
      db.run(`CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT DEFAULT 'planning',
        priority TEXT DEFAULT 'medium',
        estimated_duration INTEGER,
        actual_duration INTEGER,
        success_criteria JSON,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        parent_task_id TEXT,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT DEFAULT 'pending',
        agent_id TEXT,
        workflow_id TEXT,
        required_tools JSON,
        estimated_duration INTEGER,
        order_index INTEGER,
        dependencies JSON,
        progress INTEGER DEFAULT 0,
        input JSON,
        output JSON,
        error TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        started_at DATETIME,
        completed_at DATETIME,
        FOREIGN KEY (goal_id) REFERENCES goals(id),
        FOREIGN KEY (parent_task_id) REFERENCES tasks(id),
        FOREIGN KEY (agent_id) REFERENCES agents(id),
        FOREIGN KEY (workflow_id) REFERENCES workflows(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS task_executions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        workflow_execution_id TEXT,
        status TEXT NOT NULL,
        progress INTEGER DEFAULT 0,
        output JSON,
        error_message TEXT,
        credits_used REAL DEFAULT 0,
        started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME,
        FOREIGN KEY (task_id) REFERENCES tasks(id),
        FOREIGN KEY (agent_id) REFERENCES agents(id),
        FOREIGN KEY (workflow_execution_id) REFERENCES workflow_executions(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS goal_outputs (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        task_id TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        file_path TEXT,
        output_type TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (goal_id) REFERENCES goals(id),
        FOREIGN KEY (task_id) REFERENCES tasks(id)
      )`);

      // Evaluation system tables
      db.run(`CREATE TABLE IF NOT EXISTS goal_evaluations (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        evaluation_type TEXT DEFAULT 'automatic',
        overall_score REAL,
        passed INTEGER DEFAULT 0,
        evaluation_data JSON,
        feedback TEXT,
        evaluated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        evaluated_by TEXT DEFAULT 'system',
        FOREIGN KEY (goal_id) REFERENCES goals(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS task_evaluations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        goal_evaluation_id TEXT,
        criteria_met JSON,
        score REAL,
        feedback TEXT,
        evaluated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (task_id) REFERENCES tasks(id),
        FOREIGN KEY (goal_evaluation_id) REFERENCES goal_evaluations(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS golden_standards (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        success_score REAL,
        template_data JSON,
        created_by TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (goal_id) REFERENCES goals(id),
        FOREIGN KEY (created_by) REFERENCES users(id)
      )`);

      db.run(
        `CREATE TABLE IF NOT EXISTS conversation_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT UNIQUE NOT NULL,
        user_id TEXT,
        initial_prompt TEXT,
        full_history TEXT,
        final_response TEXT,
        tool_calls TEXT,
        errors TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
      );
}

function defineCoreTablesPart4(db, createIndex) {


      // Per-conversation context bindings (active skill, active goal, etc.).
      // Kept separate from conversation_logs so the row can be created lazily
      // when the user attaches a skill/goal *before* sending any message.
      db.run(
        `CREATE TABLE IF NOT EXISTS conversation_settings (
        conversation_id TEXT PRIMARY KEY,
        user_id TEXT,
        active_skill_id TEXT,
        active_goal_id TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`
      );

      createIndex(`CREATE INDEX IF NOT EXISTS idx_conversation_settings_user_id ON conversation_settings(user_id)`);

      // Every real change to the account default provider/model, with the
      // writer that made it. The default has been rewritten by code paths
      // nobody could name afterwards; this makes the next one a lookup.
      // Bounded per user by UserModel (newest 200 kept).
      db.run(
        `CREATE TABLE IF NOT EXISTS default_ai_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        previous_provider TEXT,
        previous_model TEXT,
        provider TEXT,
        model TEXT,
        source TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
      );

      createIndex(`CREATE INDEX IF NOT EXISTS idx_default_ai_changes_user ON default_ai_changes(user_id, id)`);

      // Routing decision log — the router's own audit trail (2026-08-14).
      //
      // Separate from llm_calls on purpose. The ledger records what a call
      // COST; this records what the router CHOSE, what it rejected, and what
      // the account default WOULD have cost. Without the counterfactual there
      // is no way to tell a good decision from a lucky one after the fact.
      //
      // It is also what makes shadow mode possible: `shadow = 1` marks a
      // decision that was computed and recorded but NOT executed, so the
      // router can be evaluated against real traffic before it is allowed to
      // touch a single request.
      db.run(
        `CREATE TABLE IF NOT EXISTS routing_decisions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        conversation_id TEXT,
        origin TEXT,
        mode TEXT,
        policy TEXT,
        stake TEXT,
        verifiability TEXT,
        chosen_provider TEXT,
        chosen_model TEXT,
        chosen_reason TEXT,
        baseline_provider TEXT,
        baseline_model TEXT,
        predicted_cost_usd REAL,
        baseline_cost_usd REAL,
        candidates_considered INTEGER,
        shadow INTEGER DEFAULT 0,
        chain TEXT,
        ts DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`
      );

      createIndex(`CREATE INDEX IF NOT EXISTS idx_routing_decisions_user_ts ON routing_decisions(user_id, ts)`);

      // Migration: per-conversation AI override (provider + model). NULL means
      // "inherit" — the conversation follows the global default. Lives here
      // rather than a new table because conversation_settings already models
      // exactly this: lazily-created per-conversation bindings.
      const conversationAiColumns = [
        { table: 'conversation_settings', name: 'provider', type: 'TEXT' },
        { table: 'conversation_settings', name: 'model', type: 'TEXT' },
        // Dynamic routing (2026-08-14): 'pinned' | 'default' | 'dynamic'.
        // NULL means the conversation has never expressed an opinion, which
        // resolves identically to 'default' — so every pre-existing row keeps
        // its exact behaviour with no backfill. See routingMode.js.
        { table: 'conversation_settings', name: 'routing_mode', type: 'TEXT' },
      ];
      conversationAiColumns.forEach((col) => {
        db.run(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to ${col.table}:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to ${col.table} table`);
          }
        });
      });

      // Persist Codex CLI thread IDs so conversations can resume after restarts
      db.run(
        `CREATE TABLE IF NOT EXISTS codex_threads (
        user_id TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'openai-codex',
        scope TEXT NOT NULL DEFAULT 'conversation',
        conversation_id TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, provider, scope, conversation_id)
      )`
      );

      db.run(
        `CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        webhook_url TEXT NOT NULL,
        method TEXT,
        auth_type TEXT,
        status TEXT DEFAULT 'active',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (workflow_id) REFERENCES workflows(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`
      );

      // Hosted webhooks (2026-09): each workflow's inbound URL lives on
      // webhooks.agnt.gg. endpoint_id/slug identify it there; cursor is the
      // receivedAt of the last event handed to the engine, so a restart
      // resumes without replaying or skipping.
      [
        { name: 'endpoint_id', type: 'TEXT' },
        { name: 'slug', type: 'TEXT' },
        { name: 'cursor', type: 'INTEGER' },
      ].forEach((col) => {
        db.run(`ALTER TABLE webhooks ADD COLUMN ${col.name} ${col.type}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) {
            console.error(`Error adding ${col.name} column to webhooks:`, err);
          } else if (!err) {
            console.log(`✓ Added ${col.name} column to webhooks table`);
          }
        });
      });
}

function defineCoreTablesPart5(db, createIndex) {


      // Durable read positions for shared trigger sources (the account inbox).
      // See TriggerCursorModel: without it a restart skipped everything that
      // arrived while the app was down or the hosted instance was asleep.
      db.run(
        `CREATE TABLE IF NOT EXISTS trigger_cursors (
        source TEXT PRIMARY KEY,
        cursor INTEGER NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`
      );

      // ==================== OAUTH_TOKENS TABLE ====================
      db.run(`CREATE TABLE IF NOT EXISTS oauth_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        expires_at INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id),
        UNIQUE(user_id, provider_id)
      )`);

      // ==================== API_KEYS TABLE ====================
      db.run(`CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        api_key TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id),
        UNIQUE(user_id, provider_id)
      )`);

      // Website logins the AGNT browser fills in (services/browserLogins.js).
      db.run(`CREATE TABLE IF NOT EXISTS browser_logins (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        site TEXT NOT NULL,
        username TEXT,
        password TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, site)
      )`);

      db.run(
        `CREATE TABLE IF NOT EXISTS custom_openai_providers (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key TEXT,
        models TEXT,
        is_active INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`
      );

      // Migration: declared model list for gateways with no /v1/models endpoint
      // (2026-08-24). Some OpenAI-compatible providers — api.cline.bot among
      // them — return 404 for an authenticated GET /v1/models, which made the
      // supported "add a custom provider" path a dead end for them. NULL keeps
      // the existing auto-discovery behaviour, so every existing row is
      // unchanged and this is additive.
      db.run(`ALTER TABLE custom_openai_providers ADD COLUMN models TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding models column to custom_openai_providers:', err);
        }
      });

      // Agent execution tracking tables - for displaying agent runs in Runs screen
      db.run(`CREATE TABLE IF NOT EXISTS agent_executions (
        id TEXT PRIMARY KEY,
        agent_id TEXT,
        agent_name TEXT,
        user_id TEXT NOT NULL,
        conversation_id TEXT,
        status TEXT NOT NULL DEFAULT 'started',
        start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
        end_time DATETIME,
        credits_used REAL DEFAULT 0,
        tool_calls_count INTEGER DEFAULT 0,
        initial_prompt TEXT,
        final_response TEXT,
        error TEXT,
        provider TEXT,
        model TEXT,
        FOREIGN KEY (agent_id) REFERENCES agents(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      // Additive and nullable: old runs have unknown telemetry, never invented zeros.
      db.run('ALTER TABLE agent_executions ADD COLUMN execution_telemetry TEXT', (err) => {
        if (err && !err.message.includes('duplicate column name')) console.error('Execution telemetry migration failed:', err.message);
      });

      // Returned policy-processed evidence is separate from content-free telemetry.
      db.run('ALTER TABLE agent_executions ADD COLUMN returned_tool_receipts TEXT', (err) => {
        if (err && !err.message.includes('duplicate column name')) console.error('Receipt migration failed');
      });

      // Index for faster agent execution lookups
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_executions_user_id ON agent_executions(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_executions_agent_id ON agent_executions(agent_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_executions_user_start ON agent_executions(user_id, start_time)`);

      // How much larger a real request is than our estimate of it, per
      // provider+model. Learned from provider-reported usage rather than
      // configured: CLI-backed providers (Claude Code, Codex, Kimi) inject
      // their own preamble and built-in tools into every request, and AGNT
      // never receives those bytes, so the only way to know their cost is to
      // measure the response. Keyed by provider+model because it is a property
      // of the backend, not of any one conversation.
      db.run(`CREATE TABLE IF NOT EXISTS estimate_calibration (
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        ratio REAL NOT NULL,
        samples INTEGER NOT NULL DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (provider, model)
      )`);
}

export function defineCoreTables(db, createIndex) {
  defineCoreTablesPart1(db, createIndex);
  defineCoreTablesPart2(db, createIndex);
  defineCoreTablesPart3(db, createIndex);
  defineCoreTablesPart4(db, createIndex);
  defineCoreTablesPart5(db, createIndex);
}
