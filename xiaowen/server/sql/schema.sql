CREATE TABLE IF NOT EXISTS wiki_entries (
  id SERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  category TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT 'GUIDE',
  entity_code TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL DEFAULT '',
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_kind TEXT NOT NULL DEFAULT 'curated',
  source_url TEXT NOT NULL DEFAULT '',
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE wiki_entries ADD COLUMN IF NOT EXISTS entity_type TEXT NOT NULL DEFAULT 'GUIDE';
ALTER TABLE wiki_entries ADD COLUMN IF NOT EXISTS entity_code TEXT NOT NULL DEFAULT '';
ALTER TABLE wiki_entries ADD COLUMN IF NOT EXISTS data_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE wiki_entries ADD COLUMN IF NOT EXISTS source_kind TEXT NOT NULL DEFAULT 'curated';

CREATE INDEX IF NOT EXISTS idx_wiki_category ON wiki_entries(category);
CREATE INDEX IF NOT EXISTS idx_wiki_entity_code ON wiki_entries(entity_code);
CREATE INDEX IF NOT EXISTS idx_wiki_entity_type ON wiki_entries(entity_type);
CREATE INDEX IF NOT EXISTS idx_wiki_source_kind ON wiki_entries(source_kind);

CREATE TABLE IF NOT EXISTS strategies (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global',
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  priority INT NOT NULL DEFAULT 50,
  trigger_condition TEXT NOT NULL DEFAULT '',
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  abandon_condition TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence REAL NOT NULL DEFAULT 0.75,
  source_kind TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_strategies_category ON strategies(category);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  leader TEXT NOT NULL,
  civilization TEXT NOT NULL,
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  game_modes JSONB NOT NULL DEFAULT '[]'::jsonb,
  difficulty TEXT NOT NULL DEFAULT '神级',
  game_speed TEXT NOT NULL DEFAULT '标准',
  map_type TEXT NOT NULL DEFAULT '盘古大陆',
  status TEXT NOT NULL CHECK (status IN ('ongoing', 'completed')),
  result TEXT NOT NULL DEFAULT '',
  current_turn INT NOT NULL DEFAULT 1,
  host_name TEXT NOT NULL DEFAULT 'civ6-windows',
  external_match_id TEXT NOT NULL DEFAULT '',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

ALTER TABLE matches ADD COLUMN IF NOT EXISTS game_modes JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_matches_status ON matches(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS match_configs (
  match_id TEXT PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
  load_all_strategies BOOLEAN NOT NULL DEFAULT TRUE,
  disabled_strategy_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  victory_goal TEXT NOT NULL DEFAULT '科技胜利',
  intent_style TEXT NOT NULL DEFAULT '防守反击',
  style_tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  hard_constraints JSONB NOT NULL DEFAULT '[]'::jsonb,
  thinking_intensity TEXT NOT NULL DEFAULT 'adaptive',
  thinking_scope JSONB NOT NULL DEFAULT '["tactical","economy","diplomacy","grand_strategy"]'::jsonb,
  action_mode TEXT NOT NULL DEFAULT 'manual' CHECK (action_mode IN ('auto', 'manual', 'advise_only')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE match_configs
  ALTER COLUMN thinking_intensity SET DEFAULT 'adaptive',
  DROP CONSTRAINT IF EXISTS match_configs_thinking_intensity_check,
  ADD CONSTRAINT match_configs_thinking_intensity_check
    CHECK (thinking_intensity IN ('fast', 'standard', 'deep', 'adaptive'));

CREATE TABLE IF NOT EXISTS match_turns (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  turn_number INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'settled',
  summary TEXT NOT NULL DEFAULT '',
  action_mode_used TEXT NOT NULL DEFAULT 'manual',
  thinking_duration_ms INT NOT NULL DEFAULT 0,
  unit_action_count INT NOT NULL DEFAULT 0,
  hostile_alert_level TEXT NOT NULL DEFAULT 'none',
  resources_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  units_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  cities_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  factions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  plans_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  thinking_chain_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  unit_final_actions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  map_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  context_usage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, turn_number)
);

ALTER TABLE match_turns ADD COLUMN IF NOT EXISTS map_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE match_turns ADD COLUMN IF NOT EXISTS context_usage_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_match_turns_match_turn ON match_turns(match_id, turn_number DESC);

-- V1 Round 1: Verifiable observations, decision revisions, and action execution audit trail
CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY,
  match_id TEXT REFERENCES matches(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  session TEXT NOT NULL,
  player INT NOT NULL DEFAULT 0,
  turn_number INT NOT NULL,
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  state_version TEXT NOT NULL DEFAULT '',
  quality TEXT NOT NULL DEFAULT 'trusted',
  world_json JSONB NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_observations_match_turn ON observations(match_id, turn_number DESC, observed_at DESC);

CREATE TABLE IF NOT EXISTS decision_plans (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  turn_number INT NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  observation_id TEXT REFERENCES observations(id) ON DELETE SET NULL,
  session TEXT NOT NULL,
  model_preset TEXT NOT NULL DEFAULT '',
  action_mode TEXT NOT NULL DEFAULT 'manual',
  status TEXT NOT NULL DEFAULT 'pending_review',
  parse_failed BOOLEAN NOT NULL DEFAULT FALSE,
  parse_error TEXT NOT NULL DEFAULT '',
  user_instruction TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, turn_number, revision)
);

CREATE INDEX IF NOT EXISTS idx_decision_plans_match_turn ON decision_plans(match_id, turn_number DESC, revision DESC);

CREATE TABLE IF NOT EXISTS action_executions (
  step_id TEXT PRIMARY KEY,
  plan_id TEXT REFERENCES decision_plans(id) ON DELETE SET NULL,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  turn_number INT NOT NULL,
  step_index INT NOT NULL DEFAULT 0,
  request_id TEXT UNIQUE NOT NULL,
  action_code TEXT NOT NULL,
  parameters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  expected_session TEXT NOT NULL,
  expected_turn INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'submitting',
  submit_status TEXT NOT NULL DEFAULT '',
  submit_detail TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'pending',
  verification_summary TEXT NOT NULL DEFAULT '',
  verification_evidence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  player_override_detected BOOLEAN NOT NULL DEFAULT FALSE,
  before_observation_id TEXT REFERENCES observations(id) ON DELETE SET NULL,
  after_observation_id TEXT REFERENCES observations(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_action_executions_match_turn ON action_executions(match_id, turn_number DESC, created_at DESC);

-- Evidence is derived from immutable decision revisions; publication is a human decision.
ALTER TABLE decision_plans ADD COLUMN IF NOT EXISTS learning_json JSONB NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS lesson_reviews (
  ruleset TEXT NOT NULL,
  rule TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved','rejected','candidate')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ruleset,rule,version)
);
CREATE TABLE IF NOT EXISTS lesson_evidence (
  plan_id TEXT REFERENCES decision_plans(id) ON DELETE CASCADE,
  rule TEXT NOT NULL,
  version TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT NOT NULL,
  PRIMARY KEY (plan_id,rule,version)
);
CREATE TABLE IF NOT EXISTS learning_trials (
  id SERIAL PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES decision_plans(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  model TEXT NOT NULL,
  input_json JSONB NOT NULL,
  baseline_json JSONB NOT NULL,
  proposed_json JSONB NOT NULL,
  preference TEXT CHECK (preference IN ('baseline','proposed','neither')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_learning_trials_plan ON learning_trials(plan_id);
CREATE INDEX IF NOT EXISTS idx_action_executions_plan ON action_executions(plan_id);
ALTER TABLE match_configs ADD COLUMN IF NOT EXISTS auto_stop_turn INT;

-- Autonomous self-improvement: multi-dimensional evaluations, dynamic lessons, auto-gate, and lifecycle tracking
CREATE TABLE IF NOT EXISTS turn_evaluations (
  plan_id TEXT PRIMARY KEY REFERENCES decision_plans(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  turn_number INT NOT NULL,
  session TEXT NOT NULL,
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  overall_score REAL NOT NULL,
  execution_score REAL NOT NULL,
  tactical_score REAL NOT NULL,
  economy_score REAL NOT NULL,
  tempo_score REAL,
  horizon_settled INT NOT NULL DEFAULT 0,
  severe_incident BOOLEAN NOT NULL DEFAULT FALSE,
  deductions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_turn_evaluations_match_turn ON turn_evaluations(match_id, turn_number DESC);
CREATE INDEX IF NOT EXISTS idx_turn_evaluations_ruleset_score ON turn_evaluations(ruleset, overall_score);

CREATE TABLE IF NOT EXISTS learned_lessons (
  id TEXT PRIMARY KEY,
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  origin TEXT NOT NULL DEFAULT 'auto_reflect' CHECK (origin IN ('builtin', 'auto_reflect')),
  category TEXT NOT NULL DEFAULT 'tactical',
  title TEXT NOT NULL,
  condition_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  advice TEXT NOT NULL,
  anti_pattern TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (
    status IN ('candidate', 'gating', 'trial', 'active', 'retired', 'locked_disabled', 'locked_active')
  ),
  confidence REAL NOT NULL DEFAULT 0.5,
  stats_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_plan_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_learned_lessons_ruleset_status ON learned_lessons(ruleset, status, confidence DESC);

CREATE TABLE IF NOT EXISTS lesson_applications (
  id SERIAL PRIMARY KEY,
  lesson_id TEXT NOT NULL REFERENCES learned_lessons(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES decision_plans(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  turn_number INT NOT NULL,
  status_at_apply TEXT NOT NULL,
  settled_horizon INT NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'improved', 'neutral', 'regressed')),
  score_delta REAL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (lesson_id, plan_id)
);
CREATE INDEX IF NOT EXISTS idx_lesson_applications_lesson ON lesson_applications(lesson_id, created_at DESC);

CREATE TABLE IF NOT EXISTS auto_gate_runs (
  id SERIAL PRIMARY KEY,
  lesson_id TEXT NOT NULL REFERENCES learned_lessons(id) ON DELETE CASCADE,
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'inconclusive')),
  summary TEXT NOT NULL DEFAULT '',
  pain_tested INT NOT NULL DEFAULT 0,
  pain_improved INT NOT NULL DEFAULT 0,
  anchor_tested INT NOT NULL DEFAULT 0,
  anchor_regressed INT NOT NULL DEFAULT 0,
  details_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auto_gate_runs_lesson ON auto_gate_runs(lesson_id, created_at DESC);
CREATE TABLE IF NOT EXISTS auto_gate_progress (
  lesson_id TEXT PRIMARY KEY REFERENCES learned_lessons(id) ON DELETE CASCADE,
  run_key TEXT NOT NULL,
  details_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reflection_logs (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  trigger_kind TEXT NOT NULL,
  turn_range TEXT NOT NULL DEFAULT '',
  plan_id TEXT REFERENCES decision_plans(id) ON DELETE SET NULL,
  summary TEXT NOT NULL DEFAULT '',
  lesson_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_reflection_logs_match ON reflection_logs(match_id, created_at DESC);

-- Experiment groups for repeated-run comparison
ALTER TABLE matches ADD COLUMN IF NOT EXISTS experiment_group TEXT NOT NULL DEFAULT '';
ALTER TABLE matches ADD COLUMN IF NOT EXISTS run_index INT NOT NULL DEFAULT 1;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS spawn_fingerprint TEXT NOT NULL DEFAULT '';
ALTER TABLE matches ADD COLUMN IF NOT EXISTS save_identity TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_matches_experiment_group ON matches(experiment_group, run_index);

-- Allow global user_feedback lessons in learned_lessons
ALTER TABLE learned_lessons DROP CONSTRAINT IF EXISTS learned_lessons_origin_check;
ALTER TABLE learned_lessons ADD CONSTRAINT learned_lessons_origin_check CHECK (
  origin IN ('builtin', 'auto_reflect', 'user_feedback')
);

-- Persistent queue for chat-mode player feedback so restarts never drop distillation jobs
CREATE TABLE IF NOT EXISTS user_feedback_queue (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  turn_number INT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_feedback_queue_pending ON user_feedback_queue(status, created_at ASC);

-- v0.0.2: preserve the original evaluation before recomputing historical plans.
ALTER TABLE turn_evaluations ADD COLUMN IF NOT EXISTS evaluator_version TEXT NOT NULL DEFAULT 'legacy';
CREATE TABLE IF NOT EXISTS evaluation_history (
  plan_id TEXT REFERENCES decision_plans(id) ON DELETE CASCADE,
  evaluator_version TEXT NOT NULL,
  horizon INT NOT NULL,
  evaluation_json JSONB NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plan_id, evaluator_version, horizon)
);
INSERT INTO evaluation_history (plan_id, evaluator_version, horizon, evaluation_json)
SELECT plan_id, evaluator_version, horizon_settled, to_jsonb(e)
FROM turn_evaluations e WHERE evaluator_version = 'legacy'
ON CONFLICT DO NOTHING;

ALTER TABLE evaluation_history ADD COLUMN IF NOT EXISTS latest_json JSONB;

CREATE TABLE IF NOT EXISTS turn_evaluation_rollups (
  match_id TEXT REFERENCES matches(id) ON DELETE CASCADE,
  session TEXT NOT NULL,
  turn_number INT NOT NULL,
  evaluator_version TEXT NOT NULL,
  horizon INT NOT NULL,
  evaluation_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (match_id, session, turn_number, evaluator_version, horizon)
);
ALTER TABLE lesson_applications ADD COLUMN IF NOT EXISTS lesson_snapshot JSONB;
CREATE TABLE IF NOT EXISTS lesson_outcomes (
  application_id INT REFERENCES lesson_applications(id) ON DELETE CASCADE,
  evaluator_version TEXT NOT NULL,
  horizon INT NOT NULL,
  confirmed_steps JSONB NOT NULL DEFAULT '[]',
  evidence_json JSONB NOT NULL DEFAULT '{}',
  outcome TEXT NOT NULL CHECK (outcome IN ('unverified','observed','improved','neutral','regressed')),
  score_delta REAL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (application_id, evaluator_version, horizon)
);

CREATE TABLE IF NOT EXISTS experiment_protocols (
  match_id TEXT PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
  pairing_key TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('control','candidate')),
  candidate_id TEXT NOT NULL,
  candidate_json JSONB NOT NULL,
  config_json JSONB NOT NULL,
  strategies_json JSONB NOT NULL,
  lessons_json JSONB NOT NULL,
  model TEXT NOT NULL,
  evaluator_version TEXT NOT NULL,
  checkpoint INT NOT NULL CHECK (checkpoint >= 16),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_experiment_protocol_pair ON experiment_protocols(pairing_key);

ALTER TABLE matches ADD COLUMN IF NOT EXISTS terminal_json JSONB;
ALTER TABLE learned_lessons ADD COLUMN IF NOT EXISTS parent_id TEXT;
ALTER TABLE learned_lessons ADD COLUMN IF NOT EXISTS expected_outcome TEXT NOT NULL DEFAULT '';
ALTER TABLE learned_lessons ADD COLUMN IF NOT EXISTS failure_condition TEXT NOT NULL DEFAULT '';
ALTER TABLE learned_lessons ADD COLUMN IF NOT EXISTS counter_examples_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE experiment_protocols ADD COLUMN IF NOT EXISTS knowledge_fingerprint TEXT NOT NULL DEFAULT '';

-- V2 Persistent long-term strategic plans (strictly branch-isolated by session/player/ruleset/turn)
ALTER TABLE match_configs ADD COLUMN IF NOT EXISTS enable_long_term_plan BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS match_strategic_plans (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  session TEXT NOT NULL,
  player INT NOT NULL DEFAULT 0,
  ruleset TEXT NOT NULL DEFAULT 'RULESET_EXPANSION_2',
  turn_number INT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  trigger_reason TEXT NOT NULL DEFAULT 'initial',
  victory_goal TEXT NOT NULL DEFAULT '',
  locked_by_user BOOLEAN NOT NULL DEFAULT FALSE,
  plan_json JSONB NOT NULL,
  progress_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, session, player, ruleset, version)
);
CREATE INDEX IF NOT EXISTS idx_strategic_plans_branch_turn
  ON match_strategic_plans(match_id, session, player, ruleset, turn_number DESC, version DESC);

-- LLM output truncation audit trail (records every max_tokens / finish_reason=length truncation)
CREATE TABLE IF NOT EXISTS llm_truncation_events (
  id SERIAL PRIMARY KEY,
  call_site TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'local',
  model TEXT NOT NULL DEFAULT '',
  match_id TEXT,
  turn_number INT,
  max_tokens INT NOT NULL DEFAULT 0,
  reasoning_effort TEXT NOT NULL DEFAULT '',
  reasoning_budget_tokens INT,
  prompt_tokens INT,
  completion_tokens INT,
  reasoning_tokens INT,
  content_length INT NOT NULL DEFAULT 0,
  finish_reason TEXT NOT NULL DEFAULT '',
  parse_failed BOOLEAN NOT NULL DEFAULT FALSE,
  detail TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE llm_truncation_events ADD COLUMN IF NOT EXISTS event_kind TEXT NOT NULL DEFAULT 'output';
CREATE INDEX IF NOT EXISTS idx_llm_truncation_events_created ON llm_truncation_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_truncation_events_site ON llm_truncation_events(call_site, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_truncation_events_match ON llm_truncation_events(match_id, turn_number, created_at DESC);

-- Autonomous single-player campaigns. A scheduled start remains in the denominator
-- even if no live match record can be created for it.
CREATE TABLE IF NOT EXISTS autonomy_campaigns (
  id text PRIMARY KEY, scope text NOT NULL, config jsonb NOT NULL, state text NOT NULL,
  detail text NOT NULL DEFAULT '', report jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS autonomy_one_active ON autonomy_campaigns ((true))
  WHERE state IN ('running','stopping');
CREATE TABLE IF NOT EXISTS autonomy_games (
  id text PRIMARY KEY, campaign text NOT NULL REFERENCES autonomy_campaigns(id),
  seq int NOT NULL, round int NOT NULL, seed int NOT NULL, role text NOT NULL,
  version text NOT NULL, result text NOT NULL DEFAULT 'scheduled',
  identity text NOT NULL DEFAULT '', turn int NOT NULL DEFAULT 0,
  reason text NOT NULL DEFAULT '', recovered int NOT NULL DEFAULT 0,
  ending jsonb, checkpoint jsonb, metrics jsonb, started_at timestamptz, ended_at timestamptz,
  UNIQUE(campaign,seq)
);
ALTER TABLE autonomy_games ADD COLUMN IF NOT EXISTS difficulty text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS autonomy_fresh_seed ON autonomy_games(seed)
  WHERE role IN ('play','deity','control','train');
CREATE INDEX IF NOT EXISTS autonomy_games_identity ON autonomy_games(identity);
CREATE TABLE IF NOT EXISTS autonomy_decisions (
  id text PRIMARY KEY, game_id text NOT NULL REFERENCES autonomy_games(id),
  turn int NOT NULL, observation_id text NOT NULL, goal text NOT NULL,
  choices jsonb NOT NULL, selected jsonb NOT NULL, receipt jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS autonomy_decisions_game ON autonomy_decisions(game_id,created_at);
CREATE TABLE IF NOT EXISTS autonomy_preferences (
  identity text PRIMARY KEY, scope text NOT NULL, game_a text NOT NULL REFERENCES autonomy_games(id),
  game_b text NOT NULL REFERENCES autonomy_games(id), sample jsonb NOT NULL,
  evidence jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS autonomy_models (
  id text PRIMARY KEY, parent text NOT NULL, scope text NOT NULL, campaign text NOT NULL REFERENCES autonomy_campaigns(id),
  model jsonb NOT NULL, state text NOT NULL, training jsonb NOT NULL, evaluation jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS autonomy_stable ON autonomy_models(scope) WHERE state='stable';
CREATE TABLE IF NOT EXISTS autonomy_events (
  id bigserial PRIMARY KEY, campaign text NOT NULL REFERENCES autonomy_campaigns(id),
  game_id text, kind text NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS autonomy_events_campaign ON autonomy_events(campaign,id);

-- A continuation is valid only between verified actions. NULL also fences in-flight commands.
ALTER TABLE autonomy_games ADD COLUMN IF NOT EXISTS continuation jsonb;
ALTER TABLE autonomy_games ADD COLUMN IF NOT EXISTS opening jsonb;
ALTER TABLE autonomy_games ADD COLUMN IF NOT EXISTS diagnosis jsonb;
ALTER TABLE autonomy_decisions ADD COLUMN IF NOT EXISTS context jsonb;
CREATE INDEX IF NOT EXISTS autonomy_games_campaign_running ON autonomy_games(campaign) WHERE result='running';
ALTER TABLE autonomy_games ADD COLUMN IF NOT EXISTS stage text NOT NULL DEFAULT 'full';
