function defineFeatureTablesPart1(db, createIndex) {


      // ==================== EXECUTION LEDGER (PRD-122) ====================
      // One row per LLM request/response round-trip, written by exactly one
      // caller: services/execution/LedgerRecorder.js.
      //
      // This table exists because four subsystems (orchestrator chat, workflow
      // LLM node, goal task, goal evaluation) each invented their own
      // bookkeeping and two of them kept no books at all — so "what did this
      // cost?" was not answerable from AGNT's own data.
      //
      // cost_usd IS NULLABLE ON PURPOSE. NULL means "this model has no pricing
      // metadata, so the cost is unknown". Writing 0 there is the exact defect
      // this table was created to fix (see the old `0 as estimated_cost` in
      // ExecutionModel._computeActivityRaw), so every aggregate reports an
      // unpriced COUNT alongside the SUM rather than presenting a total it
      // cannot vouch for.
      //
      // is_notional is frozen at write time rather than looked up at read time:
      // a provider can move between subscription and metered billing, and a
      // historical row must keep describing what was actually true when it was
      // written.
      db.run(`CREATE TABLE IF NOT EXISTS llm_calls (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        execution_id TEXT,
        parent_execution_id TEXT,
        root_execution_id TEXT,
        origin TEXT NOT NULL,
        origin_id TEXT,
        conversation_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        cache_write_5m_tokens INTEGER DEFAULT 0,
        cache_write_1h_tokens INTEGER DEFAULT 0,
        cost_usd REAL,
        uncached_cost_usd REAL,
        is_notional INTEGER DEFAULT 0,
        duration_ms INTEGER,
        status TEXT NOT NULL DEFAULT 'ok',
        error TEXT,
        ts DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_llm_calls_user_ts ON llm_calls(user_id, ts)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_llm_calls_execution ON llm_calls(execution_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_llm_calls_root ON llm_calls(root_execution_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_llm_calls_origin ON llm_calls(origin, origin_id)`);

      // Cross-process tripwire for dropped ledger writes.
      //
      // recordLlmCall never throws — losing a bookkeeping row must not fail a
      // provider response the user already paid for. The counter is what keeps
      // that swallow honest, and it MUST be shared: AGNT runs the workflow
      // engine in a separate OS process (backend/src/workflow/WorkflowProcess.js)
      // from the HTTP API, so a counter held in one process's memory is
      // structurally blind to failures in the other — a tripwire that cannot
      // trip for the very path most likely to break.
      //
      // Keyed by process role so a failure can be traced to the process that
      // suffered it. Written best-effort: if THIS write fails too, it is
      // swallowed, because bookkeeping about bookkeeping must never be fatal.
      // Durable mirror of providerConfigs' in-memory dynamicPricingCache
      // (PRD-122). That cache is populated whenever a provider's model list is
      // fetched — including per-model pricing for catalogs that publish it —
      // but it lived only in one process's memory and died on restart. So the
      // boot-time repricer, which runs before any client opens a model picker,
      // could never use it, and models AGNT had already seen priced went
      // "unknown" again every boot. Every process hydrates from this table at
      // startup; registerDynamicPricing writes through to it best-effort.
      db.run(`CREATE TABLE IF NOT EXISTS model_metadata_cache (
        cache_key TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        metadata TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS ledger_write_failures (
        source TEXT PRIMARY KEY,
        failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_at DATETIME
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS agent_tool_executions (
        id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        tool_call_id TEXT,
        start_time DATETIME DEFAULT CURRENT_TIMESTAMP,
        end_time DATETIME,
        status TEXT NOT NULL DEFAULT 'started',
        input JSON,
        output JSON,
        error TEXT,
        credits_used REAL DEFAULT 0,
        FOREIGN KEY (execution_id) REFERENCES agent_executions(id)
      )`);

      // Index for faster agent tool execution lookups (CRITICAL for run details)
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_tool_executions_execution_id ON agent_tool_executions(execution_id)`);

      // Custom widget definitions for Widget Forge system
      db.run(`CREATE TABLE IF NOT EXISTS widget_definitions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        icon TEXT DEFAULT 'fas fa-puzzle-piece',
        category TEXT DEFAULT 'custom',
        widget_type TEXT NOT NULL DEFAULT 'html',
        source_code TEXT,
        config JSON DEFAULT '{}',
        data_bindings JSON DEFAULT '[]',
        default_size JSON DEFAULT '{"cols":4,"rows":3}',
        min_size JSON DEFAULT '{"cols":2,"rows":2}',
        is_shared INTEGER DEFAULT 0,
        is_published INTEGER DEFAULT 0,
        version TEXT DEFAULT '1.0.0',
        thumbnail TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_widget_definitions_user_id ON widget_definitions(user_id)`);
}

function defineFeatureTablesPart2(db, createIndex) {


      // Widget layouts for dynamic canvas system
      db.run(`CREATE TABLE IF NOT EXISTS widget_layouts (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        page_id TEXT NOT NULL,
        page_name TEXT NOT NULL,
        page_icon TEXT DEFAULT 'fas fa-th',
        page_order INTEGER DEFAULT 0,
        route TEXT,
        layout_data TEXT NOT NULL DEFAULT '[]',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_widget_layouts_user_id ON widget_layouts(user_id)`);

      // ==================== SKILLS TABLE ====================
      db.run(`CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT,
        license TEXT,
        compatibility TEXT,
        metadata TEXT,
        allowed_tools TEXT,
        icon TEXT DEFAULT '🧩',
        category TEXT DEFAULT 'general',
        is_builtin INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_skills_user_id ON skills(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_skills_name ON skills(name)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_skills_category ON skills(category)`);

      // Migration: add slug column for kebab-case canonical name lookup
      // "duplicate column name" is the expected outcome on every boot after
      // the first and is not worth a line; anything else is a real schema
      // failure and must not vanish into an empty callback.
      db.run(`ALTER TABLE skills ADD COLUMN slug TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding slug column to skills:', err);
        }
      });
      createIndex(`CREATE INDEX IF NOT EXISTS idx_skills_slug ON skills(slug)`);

      // ==================== SKILLFORGE TABLES ====================
      // Skill version history — tracks evolutionary lineage of skills
      db.run(`CREATE TABLE IF NOT EXISTS skill_versions (
        id TEXT PRIMARY KEY,
        skill_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        instructions TEXT NOT NULL,
        instructions_diff TEXT,
        effectiveness_score REAL,
        parent_version_id TEXT,
        source_goal_id TEXT,
        trace_analysis_summary TEXT,
        status TEXT DEFAULT 'active',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_skill_versions_skill_id ON skill_versions(skill_id)`);

      // Skill A/B test evaluations — experiment log
      db.run(`CREATE TABLE IF NOT EXISTS skill_evaluations (
        id TEXT PRIMARY KEY,
        skill_id TEXT NOT NULL,
        skill_version_id TEXT,
        user_id TEXT NOT NULL,
        source_goal_id TEXT NOT NULL,
        baseline_ses REAL,
        baseline_completion REAL,
        baseline_tool_calls INTEGER,
        baseline_errors INTEGER,
        baseline_duration_ms INTEGER,
        treatment_ses REAL,
        treatment_completion REAL,
        treatment_tool_calls INTEGER,
        treatment_errors INTEGER,
        treatment_duration_ms INTEGER,
        delta REAL,
        decision TEXT NOT NULL,
        trace_analysis TEXT,
        judge_reasoning TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_skill_evaluations_skill_id ON skill_evaluations(skill_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_skill_evaluations_user_id ON skill_evaluations(user_id)`);

      // Security policy — versioned per-user NOPE enforcement settings
      db.run(`CREATE TABLE IF NOT EXISTS security_policies (
        user_id TEXT PRIMARY KEY,
        policy_json TEXT NOT NULL DEFAULT '{}',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )`);

      // SkillForge settings — persisted per-user configuration
      db.run(`CREATE TABLE IF NOT EXISTS skillforge_settings (
        user_id TEXT PRIMARY KEY,
        settings TEXT NOT NULL DEFAULT '{}',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      // Evolution settings — controls automated insight extraction
      db.run(`CREATE TABLE IF NOT EXISTS evolution_settings (
        user_id TEXT PRIMARY KEY,
        settings TEXT NOT NULL DEFAULT '{}',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      // Evolution performance snapshots — time-series telemetry for meta-cognition
      db.run(`CREATE TABLE IF NOT EXISTS evolution_performance_snapshots (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'user',
        target_type TEXT,
        target_id TEXT,
        score REAL,
        metrics_json TEXT NOT NULL DEFAULT '{}',
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);
}

function defineFeatureTablesPart3(db, createIndex) {

      createIndex(`CREATE INDEX IF NOT EXISTS idx_evolution_perf_user ON evolution_performance_snapshots(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_evolution_perf_target ON evolution_performance_snapshots(target_type, target_id)`);

      // Evolution core run receipts — baseline vs best, delta, genome, and routing counts
      db.run(`CREATE TABLE IF NOT EXISTS evolution_core_runs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        apply_requested INTEGER NOT NULL DEFAULT 0,
        applied INTEGER NOT NULL DEFAULT 0,
        lookback_days INTEGER NOT NULL DEFAULT 7,
        pending_insights_considered INTEGER NOT NULL DEFAULT 0,
        baseline_score REAL,
        best_score REAL,
        delta REAL,
        snapshot_score REAL,
        weights_json TEXT,
        biases_json TEXT,
        genome_json TEXT,
        counts_json TEXT,
        recommendation_json TEXT,
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_evolution_core_runs_user ON evolution_core_runs(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_evolution_core_runs_created ON evolution_core_runs(created_at)`);


      // Goal iteration history for AGI loop
      db.run(`CREATE TABLE IF NOT EXISTS goal_iterations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL,
        iteration_number INTEGER NOT NULL,
        evaluation_score REAL,
        evaluation_passed INTEGER DEFAULT 0,
        world_state_snapshot JSON,
        replanned_tasks JSON,
        task_snapshot JSON,
        git_commit_hash TEXT,
        duration_ms INTEGER,
        state TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE CASCADE
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_goal_iterations_goal_id ON goal_iterations(goal_id)`);

      // ==================== EXPERIMENT ECOSYSTEM ====================
      db.run(`CREATE TABLE IF NOT EXISTS experiments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        hypothesis TEXT,
        status TEXT DEFAULT 'planned',
        type TEXT DEFAULT 'ab_test',
        benchmark_id TEXT,
        skill_id TEXT,
        source_goal_id TEXT,
        eval_dataset_id TEXT,
        config TEXT DEFAULT '{}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at DATETIME,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS experiment_runs (
        id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        variant TEXT NOT NULL,
        goal_id TEXT,
        eval_example_index INTEGER,
        status TEXT DEFAULT 'pending',
        metrics TEXT DEFAULT '{}',
        evaluation_score REAL,
        evaluation_passed INTEGER,
        judge_feedback TEXT,
        started_at DATETIME,
        completed_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (experiment_id) REFERENCES experiments(id) ON DELETE CASCADE
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS experiment_results (
        id TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        iteration INTEGER DEFAULT 1,
        control_avg_ses REAL,
        treatment_avg_ses REAL,
        delta REAL,
        confidence REAL,
        per_dimension TEXT,
        constraint_results TEXT,
        decision TEXT,
        analysis TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (experiment_id) REFERENCES experiments(id) ON DELETE CASCADE
      )`);

      db.run(`CREATE TABLE IF NOT EXISTS eval_datasets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        skill_id TEXT,
        category TEXT,
        source TEXT DEFAULT 'synthetic',
        items TEXT DEFAULT '[]',
        split_config TEXT DEFAULT '{"trainRatio":0.6,"valRatio":0.2,"holdoutRatio":0.2}',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_experiments_user_id ON experiments(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_experiments_status ON experiments(status)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_experiment_runs_experiment_id ON experiment_runs(experiment_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_experiment_results_experiment_id ON experiment_results(experiment_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_eval_datasets_user_id ON eval_datasets(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_eval_datasets_skill_id ON eval_datasets(skill_id)`);

      // ==================== PERFORMANCE INDEXES ====================
      // Agents - faster lookup by user
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agents_created_by ON agents(created_by)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agents_updated_at ON agents(updated_at DESC)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_resources_agent_id ON agent_resources(agent_id)`);

      // Goals - faster lookup by user and status
      createIndex(`CREATE INDEX IF NOT EXISTS idx_goals_user_id ON goals(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_goals_status ON goals(status)`);
}

function defineFeatureTablesPart4(db, createIndex) {


      // Tasks - faster lookup by goal
      createIndex(`CREATE INDEX IF NOT EXISTS idx_tasks_goal_id ON tasks(goal_id)`);

      // Custom tools - faster lookup by user
      createIndex(`CREATE INDEX IF NOT EXISTS idx_tools_created_by ON tools(created_by)`);

      // Webhooks - faster lookup by user
      // ==================== EVOLUTION ENGINE TABLES ====================
      // Insights — unified observations extracted from any execution trace
      db.run(`CREATE TABLE IF NOT EXISTS insights (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_context TEXT,
        target_type TEXT NOT NULL,
        target_id TEXT,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        evidence TEXT,
        confidence REAL DEFAULT 0.5,
        status TEXT DEFAULT 'pending',
        applied_at DATETIME,
        applied_result TEXT,
        occurrence_count INTEGER DEFAULT 1,
        last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_insights_user_id ON insights(user_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_insights_target ON insights(target_type, target_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_insights_status ON insights(status)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_insights_source ON insights(source_type, source_id)`);

      // Agent memory — persistent memory for agents across conversations
      db.run(`CREATE TABLE IF NOT EXISTS agent_memory (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        memory_type TEXT NOT NULL,
        content TEXT NOT NULL,
        source_conversation_id TEXT,
        relevance_score REAL DEFAULT 1.0,
        access_count INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_memory_agent_id ON agent_memory(agent_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_agent_memory_user_id ON agent_memory(user_id)`);

      // PRD-057: installed_plugin_assets — registry tying ecosystem-plugin-installed
      // assets (agents, workflows, skills, widgets) back to the plugin that owns them.
      // Walked by uninstall (clean/purge/detach modes) and update (mod-flag respect).
      db.run(`CREATE TABLE IF NOT EXISTS installed_plugin_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plugin_name TEXT NOT NULL,
        plugin_version TEXT NOT NULL,
        asset_type TEXT NOT NULL,
        asset_slug TEXT NOT NULL,
        local_id TEXT NOT NULL,
        installed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        deprecated_at DATETIME,
        UNIQUE (plugin_name, asset_type, asset_slug)
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_installed_plugin_assets_plugin ON installed_plugin_assets(plugin_name)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_installed_plugin_assets_local ON installed_plugin_assets(asset_type, local_id)`);

      // PRD-091: Closed Loop — Layer 1 (Clock)
      db.run(`CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        cron TEXT NOT NULL,
        timezone TEXT DEFAULT 'UTC',
        next_run DATETIME,
        last_run DATETIME,
        last_status TEXT,
        last_error TEXT,
        enabled INTEGER DEFAULT 1,
        on_missed TEXT DEFAULT 'fire_once',
        run_count INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run)`);
      // A routine's card: how each run works ('ask' first, or 'auto'), and the chat it was made in.
      // Existing schedules stay NULL: shown as "Asks you before acting" and "Built by hand".
      for (const column of ['run_mode TEXT', 'source_conversation_id TEXT']) {
        db.run(`ALTER TABLE schedules ADD COLUMN ${column}`, (err) => {
          if (err && !err.message.includes('duplicate column name')) console.error(`Error adding ${column} to schedules:`, err);
        });
      }

      // A trigger's next fire time, written down so it survives the process and
      // the fleet can wake a sleeping instance for it. See TriggerWakeModel.js.
      db.run(`CREATE TABLE IF NOT EXISTS trigger_wakes (
        workflow_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        next_fire_at INTEGER NOT NULL,
        anchor_at INTEGER,
        schedule_key TEXT,
        cursor TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workflow_id, node_id)
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_trigger_wakes_due ON trigger_wakes(next_fire_at)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_schedules_target ON schedules(target_type, target_id)`);

      db.run(`CREATE TABLE IF NOT EXISTS schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        run_target_id TEXT,
        fired_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        status TEXT DEFAULT 'fired',
        error TEXT,
        duration_ms INTEGER,
        output TEXT,
        FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE CASCADE
      )`);
}

function defineFeatureTablesPart5(db, createIndex) {

      // Migration: how long a run took (#95). Existing rows stay NULL.
      db.run(`ALTER TABLE schedule_runs ADD COLUMN duration_ms INTEGER`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
          console.error('Error adding duration_ms column to schedule_runs:', err);
        } else if (!err) {
          console.log('✓ Added duration_ms column to schedule_runs table');
        }
      });
      // Migration: what a run produced (runOutput.js). Existing rows stay NULL.
      db.run(`ALTER TABLE schedule_runs ADD COLUMN output TEXT`, (err) => {
        if (err && !err.message.includes('duplicate column name')) console.error('Error adding output column to schedule_runs:', err);
      });
      createIndex(`CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule ON schedule_runs(schedule_id, fired_at)`);

      // PRD-091: Layer 3 (Wallets) — linear capability budgets
      db.run(`CREATE TABLE IF NOT EXISTS wallets (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        owner_type TEXT NOT NULL,
        owner_id TEXT,
        parent_id TEXT,
        kind TEXT NOT NULL DEFAULT 'tokens',
        balance REAL NOT NULL DEFAULT 0,
        allocated REAL NOT NULL DEFAULT 0,
        consumed REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        period_start DATETIME,
        period_end DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id),
        FOREIGN KEY (parent_id) REFERENCES wallets(id) ON DELETE CASCADE
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_wallets_owner ON wallets(owner_type, owner_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_wallets_parent ON wallets(parent_id)`);

      db.run(`CREATE TABLE IF NOT EXISTS wallet_ledger (
        id TEXT PRIMARY KEY,
        wallet_id TEXT NOT NULL,
        amount REAL NOT NULL,
        op TEXT NOT NULL,
        source_kind TEXT,
        source_id TEXT,
        note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_wallet_ledger_wallet ON wallet_ledger(wallet_id, created_at)`);

      // PRD-091: Layer 5 (Contracts) — refinement-type runtime contracts
      db.run(`CREATE TABLE IF NOT EXISTS contracts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        name TEXT NOT NULL,
        predicate_json TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'mined',
        confidence REAL DEFAULT 0.5,
        status TEXT DEFAULT 'active',
        evidence_count INTEGER DEFAULT 0,
        violation_count INTEGER DEFAULT 0,
        last_violation_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_contracts_target ON contracts(target_type, target_id, status)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_contracts_user ON contracts(user_id, status)`);

      db.run(`CREATE TABLE IF NOT EXISTS contract_violations (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        runtime_value TEXT,
        severity TEXT DEFAULT 'warn',
        source_execution_id TEXT,
        observed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE CASCADE
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_contract_violations_contract ON contract_violations(contract_id, observed_at)`);

      // PRD-091: Layer 7 (FitnessScore) — mutation provenance and reward signal
      db.run(`CREATE TABLE IF NOT EXISTS mutation_history (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        insight_id TEXT,
        target_type TEXT NOT NULL,
        target_id TEXT,
        applied_via TEXT NOT NULL DEFAULT 'router',
        snapshot_kind TEXT,
        snapshot_ref TEXT,
        fitness_before REAL,
        fitness_after REAL,
        delta REAL,
        status TEXT NOT NULL DEFAULT 'applied',
        reverted_at DATETIME,
        revert_reason TEXT,
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
      )`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_mutation_history_target ON mutation_history(target_type, target_id, created_at)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_mutation_history_insight ON mutation_history(insight_id)`);
      createIndex(`CREATE INDEX IF NOT EXISTS idx_mutation_history_status ON mutation_history(status)`);

      createIndex(`CREATE INDEX IF NOT EXISTS idx_webhooks_user_id ON webhooks(user_id)`);
}

export function defineFeatureTables(db, createIndex) {
  defineFeatureTablesPart1(db, createIndex);
  defineFeatureTablesPart2(db, createIndex);
  defineFeatureTablesPart3(db, createIndex);
  defineFeatureTablesPart4(db, createIndex);
  defineFeatureTablesPart5(db, createIndex);
}
