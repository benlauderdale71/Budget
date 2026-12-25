CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  email_verified_at text,
  mfa_secret text,
  mfa_enabled integer NOT NULL DEFAULT 0,
  recovery_hashes text NOT NULL DEFAULT '[]',
  locale text NOT NULL DEFAULT 'en-US',
  time_zone text NOT NULL DEFAULT 'America/Chicago',
  week_start integer NOT NULL DEFAULT 0,
  theme text NOT NULL DEFAULT 'system',
  privacy_mode integer NOT NULL DEFAULT 0,
  ai_enabled integer NOT NULL DEFAULT 1,
  pay_cadence text NOT NULL DEFAULT 'biweekly',
  budget_approach text NOT NULL DEFAULT 'zero',
  label_mode text NOT NULL DEFAULT 'categories',
  onboarding_step text,
  alert_settings text NOT NULL DEFAULT '{}',
  dashboard_layout text NOT NULL DEFAULT '[]',
  created_at text NOT NULL,
  deleted_at text
);

CREATE TABLE IF NOT EXISTS sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  device_label text,
  user_agent text,
  created_at text NOT NULL,
  expires_at text NOT NULL,
  revoked_at text
);

CREATE TABLE IF NOT EXISTS android_login_codes (
  code_hash text PRIMARY KEY,
  browser_session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  challenge text NOT NULL,
  state text NOT NULL,
  expires_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS android_login_expiry ON android_login_codes(expires_at);

CREATE TABLE IF NOT EXISTS households (
  id text PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL,
  currency text NOT NULL,
  budget_approach text NOT NULL,
  label_mode text NOT NULL DEFAULT 'categories',
  is_demo integer NOT NULL DEFAULT 0,
  time_zone text NOT NULL DEFAULT 'America/Chicago',
  week_start integer NOT NULL DEFAULT 0,
  member_limit integer,
  plan_revision integer NOT NULL DEFAULT 0,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY (household_id, user_id)
);

CREATE TABLE IF NOT EXISTS spaces (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL,
  owner_user_id text,
  business_type text,
  currency text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS invitations (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL,
  token_hash text NOT NULL,
  expires_at text NOT NULL,
  accepted_at text,
  revoked_at text,
  reveal_summary text NOT NULL,
  created_at text NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS invitations_token_hash ON invitations (token_hash);

CREATE TABLE IF NOT EXISTS accounts (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL,
  currency text NOT NULL,
  on_budget integer NOT NULL DEFAULT 0,
  visibility text NOT NULL DEFAULT 'shared',
  owner_user_id text,
  hidden integer NOT NULL DEFAULT 0,
  archived integer NOT NULL DEFAULT 0,
  exclude_from_net_worth integer NOT NULL DEFAULT 0,
  institution text,
  mask text,
  credit_limit_minor bigint,
  apr_bps integer,
  minimum_payment_minor bigint,
  linked_account_id text,
  display_order integer NOT NULL DEFAULT 0,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS connections (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  provider text NOT NULL,
  status text NOT NULL,
  institution text,
  consent_at text,
  last_success_at text,
  error text,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS buckets (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  group_name text NOT NULL,
  kind text NOT NULL,
  flex_role text NOT NULL,
  envelope_style text NOT NULL,
  rollover text NOT NULL,
  rollover_cap_minor bigint,
  icon text,
  archived integer NOT NULL DEFAULT 0,
  hidden integer NOT NULL DEFAULT 0,
  display_order integer NOT NULL DEFAULT 0,
  target_json text,
  system_role text,
  linked_account_id text,
  purpose text,
  due_day integer,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  date text NOT NULL,
  account_id text NOT NULL,
  counter_account_id text,
  amount_minor bigint NOT NULL,
  currency text NOT NULL,
  type text NOT NULL,
  payee text NOT NULL,
  original_description text,
  bank_status text NOT NULL,
  review_status text NOT NULL,
  reviewer_user_id text,
  review_assigned_by text,
  review_assigned_at text,
  review_resolved_by text,
  review_resolved_at text,
  cleared integer NOT NULL DEFAULT 0,
  reconciled integer NOT NULL DEFAULT 0,
  locked integer NOT NULL DEFAULT 0,
  category_locked integer NOT NULL DEFAULT 0,
  flag text,
  notes text,
  check_number text,
  owner_user_id text,
  business_space_id text,
  project text,
  tax_code text,
  schedule_id text,
  refund_of_id text,
  import_batch_id text,
  provider_transaction_id text,
  client_op_id text,
  fx_json text,
  exclude_from_reports integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  deleted integer NOT NULL DEFAULT 0,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS transactions_provider_idx
  ON transactions (household_id, provider_transaction_id)
  WHERE provider_transaction_id IS NOT NULL AND deleted = 0;

CREATE UNIQUE INDEX IF NOT EXISTS transactions_client_op_idx
  ON transactions (household_id, client_op_id)
  WHERE client_op_id IS NOT NULL AND deleted = 0;

CREATE INDEX IF NOT EXISTS transactions_household_date_idx ON transactions (household_id, date);

CREATE TABLE IF NOT EXISTS splits (
  id text PRIMARY KEY,
  transaction_id text NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  bucket_id text,
  amount_minor bigint NOT NULL,
  role text NOT NULL,
  memo text,
  owner_user_id text,
  business_space_id text,
  project text,
  tax_code text
);

CREATE TABLE IF NOT EXISTS transaction_tags (
  transaction_id text NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  tag text NOT NULL,
  PRIMARY KEY (transaction_id, tag)
);

CREATE TABLE IF NOT EXISTS assignments (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  bucket_id text NOT NULL,
  period_key text NOT NULL,
  amount_minor bigint NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS assignments_unique ON assignments (space_id, bucket_id, period_key);

CREATE TABLE IF NOT EXISTS schedules (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  name text NOT NULL,
  cadence text NOT NULL,
  custom_days integer,
  next_date text NOT NULL,
  amount_minor bigint NOT NULL,
  amount_max_minor bigint,
  direction text NOT NULL,
  account_id text,
  bucket_id text,
  type text NOT NULL,
  payee text,
  owner_user_id text,
  paused integer NOT NULL DEFAULT 0,
  trial_ends text,
  renewal_date text,
  reminder_days integer DEFAULT 3,
  fulfilled_through text,
  confirmed integer NOT NULL DEFAULT 1,
  detected integer NOT NULL DEFAULT 0,
  series_id text,
  skipped_dates text NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS plan_lines (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  bucket_id text NOT NULL,
  period_key text NOT NULL,
  planned_minor bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS bank_links (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label text NOT NULL,
  secret text NOT NULL,
  created_at text NOT NULL,
  last_fetch_at text,
  revoked_at text,
  cache_json text,
  cache_fetched_at text
);
CREATE TABLE IF NOT EXISTS bank_background_sync (
  link_id text PRIMARY KEY REFERENCES bank_links(id) ON DELETE CASCADE,
  enabled_at text NOT NULL,
  next_attempt_at text NOT NULL,
  last_attempt_at text,
  last_error text
);
CREATE INDEX IF NOT EXISTS bank_background_sync_due ON bank_background_sync(next_attempt_at, link_id);
CREATE TABLE IF NOT EXISTS plaid_link_tickets (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  secret text NOT NULL,
  product text NOT NULL,
  env text NOT NULL,
  expires_at text NOT NULL,
  claim_id text,
  connection_id text
);
CREATE TABLE IF NOT EXISTS plaid_connections (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  secret text NOT NULL,
  product text NOT NULL,
  env text NOT NULL,
  institution text NOT NULL,
  item_hash text NOT NULL,
  created_at text NOT NULL,
  revoked_at text,
  UNIQUE(household_id,user_id,item_hash)
);
CREATE TABLE IF NOT EXISTS bank_posting_rules (
  id text PRIMARY KEY,
  link_id text NOT NULL REFERENCES bank_background_sync(link_id) ON DELETE CASCADE,
  external_account_id text NOT NULL,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  payee text NOT NULL,
  type text NOT NULL CHECK(type IN ('income','expense')),
  starts_after text NOT NULL,
  posted_count integer NOT NULL DEFAULT 0,
  UNIQUE (link_id, external_account_id, payee, type)
);
CREATE TABLE IF NOT EXISTS bank_previews (
  id text PRIMARY KEY,
  link_id text NOT NULL REFERENCES bank_links(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payload text NOT NULL,
  created_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS bank_imported_rows (
  link_id text NOT NULL REFERENCES bank_links(id) ON DELETE CASCADE,
  external_account_id text NOT NULL,
  external_id text NOT NULL,
  transaction_id text NOT NULL,
  fingerprint text NOT NULL,
  PRIMARY KEY (link_id, external_account_id, external_id)
);

CREATE TABLE IF NOT EXISTS income_plan_revisions (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  period_key text NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  PRIMARY KEY (household_id, space_id, period_key)
);

CREATE TABLE IF NOT EXISTS income_plan_operations (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  op_id text NOT NULL,
  fingerprint text NOT NULL,
  response_json text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY (household_id, user_id, op_id)
);

CREATE TABLE IF NOT EXISTS goals (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  bucket_id text,
  name text NOT NULL,
  target_minor bigint NOT NULL,
  target_date text,
  priority integer NOT NULL DEFAULT 1,
  purpose text,
  archived integer NOT NULL DEFAULT 0,
  notes text
);

CREATE TABLE IF NOT EXISTS holdings (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  symbol text NOT NULL,
  name text NOT NULL,
  asset_class text NOT NULL,
  sector text,
  geography text,
  quantity text NOT NULL,
  cost_basis_minor bigint,
  currency text NOT NULL
);

CREATE TABLE IF NOT EXISTS lots (
  id text PRIMARY KEY,
  holding_id text NOT NULL REFERENCES holdings(id) ON DELETE CASCADE,
  quantity text NOT NULL,
  cost_basis_minor bigint,
  acquired text NOT NULL
);

CREATE TABLE IF NOT EXISTS lot_sales (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  holding_id text NOT NULL REFERENCES holdings(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  op_id text NOT NULL,
  request_hash text NOT NULL,
  sold_on text NOT NULL,
  result_json text NOT NULL,
  created_at text NOT NULL,
  UNIQUE (household_id, user_id, op_id)
);
CREATE TABLE IF NOT EXISTS lot_tax_adjustments (
  sale_id text NOT NULL REFERENCES lot_sales(id) ON DELETE CASCADE,
  lot_id text NOT NULL,
  revision integer NOT NULL,
  disallowed_minor bigint NOT NULL,
  reference text NOT NULL,
  actor_id text REFERENCES users(id) ON DELETE SET NULL,
  created_at text NOT NULL,
  PRIMARY KEY(sale_id,lot_id,revision)
);
CREATE TABLE IF NOT EXISTS wash_sale_replacements (
  sale_id text NOT NULL REFERENCES lot_sales(id) ON DELETE CASCADE,
  sold_lot_id text NOT NULL,
  replacement_lot_id text NOT NULL,
  revision integer NOT NULL,
  basis_before_minor bigint NOT NULL,
  quantity text NOT NULL,
  tax_period_start text NOT NULL,
  reversed_at text,
  PRIMARY KEY(sale_id,sold_lot_id,revision)
);
CREATE UNIQUE INDEX IF NOT EXISTS active_wash_sale_replacement ON wash_sale_replacements(replacement_lot_id) WHERE reversed_at IS NULL;

CREATE TABLE IF NOT EXISTS quotes (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  symbol text NOT NULL,
  price_minor bigint NOT NULL,
  as_of text NOT NULL,
  source text NOT NULL,
  delayed integer NOT NULL DEFAULT 1,
  currency text NOT NULL
);

CREATE TABLE IF NOT EXISTS brokerage_imports (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  op_id text NOT NULL,
  fingerprint text NOT NULL,
  result_json text NOT NULL,
  PRIMARY KEY(household_id,user_id,op_id)
);
CREATE TABLE IF NOT EXISTS brokerage_trades (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  reference text NOT NULL,
  trade_date text NOT NULL,
  fingerprint text NOT NULL,
  result_json text NOT NULL,
  PRIMARY KEY(account_id,reference)
);
CREATE TABLE IF NOT EXISTS brokerage_trade_cash (
  account_id text NOT NULL,
  reference text NOT NULL,
  transaction_id text NOT NULL UNIQUE REFERENCES transactions(id) ON DELETE CASCADE,
  linked_at text NOT NULL,
  PRIMARY KEY(account_id,reference),
  FOREIGN KEY(account_id,reference) REFERENCES brokerage_trades(account_id,reference) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS brokerage_position_dates (
  account_id text PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  statement_date text NOT NULL
);
CREATE TABLE IF NOT EXISTS corporate_actions (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  holding_id text NOT NULL REFERENCES holdings(id) ON DELETE CASCADE,
  statement_reference text NOT NULL,
  effective_date text NOT NULL,
  kind text NOT NULL,
  cash_transaction_id text REFERENCES transactions(id) ON DELETE SET NULL,
  fingerprint text NOT NULL,
  details_json text NOT NULL,
  reversed_at text,
  UNIQUE(holding_id,statement_reference)
);
CREATE UNIQUE INDEX IF NOT EXISTS corporate_actions_active_cash ON corporate_actions(cash_transaction_id)
  WHERE cash_transaction_id IS NOT NULL AND reversed_at IS NULL;
CREATE TABLE IF NOT EXISTS portfolio_capture_settings (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  include_cash boolean NOT NULL,
  next_attempt_at text NOT NULL,
  last_error text,
  PRIMARY KEY(account_id,user_id)
);
CREATE TABLE IF NOT EXISTS portfolio_historical_closes (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol text NOT NULL,
  currency text NOT NULL,
  date text NOT NULL,
  price_minor bigint NOT NULL,
  PRIMARY KEY(account_id,user_id,symbol,currency,date)
);
CREATE TABLE IF NOT EXISTS wallet_exchange_connections (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sealed_key text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY(household_id,space_id,user_id)
);
CREATE TABLE IF NOT EXISTS wallet_exchange_matches (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exchange_id text NOT NULL,
  chain text NOT NULL,
  hash text NOT NULL,
  public_address text NOT NULL,
  quantity text NOT NULL,
  observed_at text NOT NULL,
  PRIMARY KEY(household_id,user_id,exchange_id),
  UNIQUE(household_id,user_id,chain,hash,public_address)
);
CREATE TABLE IF NOT EXISTS wallet_provider_sync (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('coinbase','crypto-app','crypto-exchange')),
  sealed_key text NOT NULL,
  generation text NOT NULL,
  sealed_snapshot text,
  last_success_at text,
  lease_until text,
  lease_token text,
  next_attempt_at text NOT NULL,
  failures integer NOT NULL DEFAULT 0,
  last_error text,
  needs_key boolean NOT NULL DEFAULT false,
  PRIMARY KEY (household_id,space_id,user_id,provider)
);
CREATE TABLE IF NOT EXISTS wallet_activity_history (
  household_id text NOT NULL, space_id text NOT NULL, user_id text NOT NULL, provider text NOT NULL,
  generation text NOT NULL, stream text NOT NULL, event_key text NOT NULL, occurred_at text NOT NULL, sealed_event text NOT NULL,
  PRIMARY KEY (household_id,space_id,user_id,provider,generation,stream,event_key),
  FOREIGN KEY (household_id,space_id,user_id,provider) REFERENCES wallet_provider_sync ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS wallet_activity_order ON wallet_activity_history
  (household_id,space_id,user_id,provider,generation,stream,occurred_at DESC,event_key DESC);
CREATE INDEX IF NOT EXISTS wallet_provider_sync_due ON wallet_provider_sync(next_attempt_at);
INSERT INTO wallet_provider_sync (household_id,space_id,user_id,provider,sealed_key,generation,next_attempt_at)
SELECT household_id,space_id,user_id,'coinbase',sealed_key,created_at,created_at FROM wallet_exchange_connections
ON CONFLICT DO NOTHING;
CREATE INDEX IF NOT EXISTS portfolio_capture_due ON portfolio_capture_settings(next_attempt_at);
CREATE TABLE IF NOT EXISTS portfolio_captures (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date text NOT NULL,
  observed_at text NOT NULL,
  currency text NOT NULL,
  market_minor bigint NOT NULL,
  cash_minor bigint NOT NULL,
  include_cash boolean NOT NULL,
  PRIMARY KEY(account_id,user_id,date,include_cash)
);

CREATE TABLE IF NOT EXISTS provider_rate_limits (
  provider text PRIMARY KEY,
  next_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_messages (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  op_id text NOT NULL,
  channel text NOT NULL,
  status text NOT NULL,
  detail text NOT NULL,
  created_at text NOT NULL,
  household_id text,
  alert_id text,
  UNIQUE (user_id, op_id)
);

CREATE TABLE IF NOT EXISTS lot_create_operations (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  op_id text NOT NULL,
  request_hash text NOT NULL,
  result_json text NOT NULL,
  PRIMARY KEY (household_id, user_id, op_id)
);

CREATE TABLE IF NOT EXISTS quote_previews (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  holding_id text NOT NULL REFERENCES holdings(id) ON DELETE CASCADE,
  previous_id text,
  payload text NOT NULL,
  created_at text NOT NULL,
  applied_at text
);

CREATE TABLE IF NOT EXISTS physical_asset_documents (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename text NOT NULL,
  data_base64 text NOT NULL,
  fingerprint text NOT NULL,
  size_bytes bigint NOT NULL,
  created_at text NOT NULL,
  UNIQUE (household_id, owner_user_id, fingerprint)
);
CREATE TABLE IF NOT EXISTS physical_assets (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payload_json text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  source_key text,
  document_id text REFERENCES physical_asset_documents(id) ON DELETE SET NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  UNIQUE (household_id, owner_user_id, source_key)
);
CREATE INDEX IF NOT EXISTS physical_assets_household ON physical_assets (household_id);
CREATE TABLE IF NOT EXISTS scheduled_asset_values (
  asset_id text PRIMARY KEY REFERENCES physical_assets(id) ON DELETE CASCADE,
  generation text NOT NULL,
  active boolean NOT NULL,
  days integer NOT NULL,
  input_json text NOT NULL,
  next_attempt_at text NOT NULL,
  last_attempt_at text,
  last_error text
);
CREATE INDEX IF NOT EXISTS scheduled_asset_due ON scheduled_asset_values(active,next_attempt_at);
CREATE TABLE IF NOT EXISTS scheduled_asset_observations (
  id text PRIMARY KEY,
  asset_id text NOT NULL REFERENCES physical_assets(id) ON DELETE CASCADE,
  generation text NOT NULL,
  observed_at text NOT NULL,
  result_json text NOT NULL
);
CREATE TABLE IF NOT EXISTS physical_asset_files (
  asset_id text NOT NULL REFERENCES physical_assets(id) ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES physical_asset_documents(id) ON DELETE CASCADE,
  PRIMARY KEY (asset_id, document_id)
);
CREATE TABLE IF NOT EXISTS physical_asset_estimates (
  id text PRIMARY KEY,
  asset_id text NOT NULL REFERENCES physical_assets(id) ON DELETE CASCADE,
  user_id text REFERENCES users(id) ON DELETE SET NULL,
  payload_json text NOT NULL,
  created_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS physical_asset_estimates_asset ON physical_asset_estimates (asset_id);
CREATE TABLE IF NOT EXISTS physical_asset_imports (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES physical_asset_documents(id) ON DELETE CASCADE,
  preview_json text NOT NULL,
  result_json text,
  confirm_hash text,
  created_at text NOT NULL,
  expires_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS valuations (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  date text NOT NULL,
  value_minor bigint NOT NULL,
  source text NOT NULL,
  note text
);

CREATE TABLE IF NOT EXISTS rules (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text,
  name text NOT NULL,
  priority integer NOT NULL,
  enabled integer NOT NULL DEFAULT 1,
  match_mode text NOT NULL,
  conditions_json text NOT NULL,
  actions_json text NOT NULL,
  stop integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS watchlists (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text,
  name text NOT NULL,
  spec_json text NOT NULL
);

CREATE TABLE IF NOT EXISTS scenarios (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  name text NOT NULL,
  adjustments_json text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  transaction_id text,
  filename text NOT NULL,
  mime text NOT NULL,
  size_bytes integer NOT NULL,
  storage_key text NOT NULL,
  created_by text NOT NULL,
  created_at text NOT NULL,
  ocr_json text
);

CREATE TABLE IF NOT EXISTS download_tokens (
  token_hash text PRIMARY KEY,
  attachment_id text NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  expires_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS comments (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  transaction_id text NOT NULL,
  user_id text NOT NULL,
  body text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id text PRIMARY KEY,
  household_id text,
  user_id text,
  action text NOT NULL,
  entity text,
  entity_id text,
  summary text NOT NULL,
  visibility text NOT NULL DEFAULT 'shared',
  owner_user_id text,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS import_batches (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  source text NOT NULL,
  status text NOT NULL,
  preview_json text NOT NULL,
  created_at text NOT NULL,
  committed_at text
);

CREATE TABLE IF NOT EXISTS applied_ops (
  household_id text NOT NULL,
  op_id text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY (household_id, op_id)
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_at text NOT NULL,
  revoked_at text,
  last_used_at text
);

CREATE TABLE IF NOT EXISTS outbox (
  id text PRIMARY KEY,
  user_id text,
  to_email text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS email_tokens (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose text NOT NULL,
  token_hash text NOT NULL,
  expires_at text NOT NULL,
  used_at text
);

CREATE TABLE IF NOT EXISTS alerts (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  kind text NOT NULL,
  dedupe_key text NOT NULL,
  fingerprint text NOT NULL DEFAULT '',
  title text NOT NULL,
  body text NOT NULL,
  entity_type text,
  entity_id text,
  href text,
  amount_minor bigint,
  status text NOT NULL DEFAULT 'unread',
  snoozed_until text,
  resolved_at text,
  resolved_reason text,
  created_at text NOT NULL,
  updated_at text,
  read_at text,
  delivery_status text NOT NULL DEFAULT 'generated',
  delivery_detail text,
  last_notified_at text,
  escalated_at text,
  channel_status text NOT NULL DEFAULT '{}',
  channel text NOT NULL DEFAULT 'inapp'
);

CREATE TABLE IF NOT EXISTS alert_preferences (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  version integer NOT NULL DEFAULT 1,
  settings_json text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (user_id, household_id)
);

CREATE TABLE IF NOT EXISTS cases (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  kind text NOT NULL,
  merchant text NOT NULL,
  status text NOT NULL,
  authorized integer NOT NULL DEFAULT 0,
  details_json text NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS credit_entries (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  score integer,
  model text,
  bureau text,
  report_date text,
  source text NOT NULL,
  factors_json text NOT NULL DEFAULT '[]',
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS checklist_items (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  done integer NOT NULL DEFAULT 0,
  notes text,
  sort integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS provider_events (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  provider text NOT NULL,
  kind text NOT NULL,
  external_id text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  occurred_on text NOT NULL,
  created_at text NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS provider_events_external ON provider_events (household_id, provider, external_id);

CREATE TABLE IF NOT EXISTS oidc_states (
  state text PRIMARY KEY,
  user_id text,
  nonce text NOT NULL,
  code_verifier text NOT NULL,
  return_path text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS service_requests (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  kind text NOT NULL,
  status text NOT NULL,
  detail text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS benchmarks (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name text NOT NULL,
  points_json text NOT NULL,
  source text NOT NULL,
  updated_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS support_messages (
  id text PRIMARY KEY,
  ticket_id text NOT NULL,
  user_id text NOT NULL,
  body text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS oidc_identities (
  issuer text NOT NULL,
  subject text NOT NULL,
  user_id text NOT NULL,
  email text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY (issuer, subject)
);

CREATE TABLE IF NOT EXISTS assistant_actions (
  id text PRIMARY KEY,
  household_id text NOT NULL,
  user_id text NOT NULL,
  kind text NOT NULL,
  payload_json text NOT NULL,
  result_json text NOT NULL,
  undone_at text,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS support_tickets (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  household_id text,
  subject text NOT NULL,
  body text NOT NULL,
  status text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS education_progress (
  user_id text NOT NULL,
  lesson_id text NOT NULL,
  completed_at text NOT NULL,
  PRIMARY KEY (user_id, lesson_id)
);

CREATE TABLE IF NOT EXISTS transaction_matches (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  keeper_id text NOT NULL,
  archived_id text NOT NULL,
  provider_copied integer NOT NULL DEFAULT 0,
  moved_attachment_ids text NOT NULL DEFAULT '[]',
  created_at text NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS transaction_matches_archived_idx ON transaction_matches (archived_id);
CREATE UNIQUE INDEX IF NOT EXISTS transaction_matches_keeper_idx ON transaction_matches (keeper_id);

CREATE TABLE IF NOT EXISTS transaction_import_sources (
  transaction_id text NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  source_row_id text NOT NULL,
  PRIMARY KEY (transaction_id, source_row_id)
);

CREATE TABLE IF NOT EXISTS saved_views (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  query_json text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS plan_archives (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  snapshot_json text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  platform text NOT NULL,
  push_token text,
  created_at text NOT NULL,
  revoked_at text
);

CREATE TABLE IF NOT EXISTS consents (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  household_id text,
  provider text NOT NULL,
  scope text NOT NULL,
  granted_at text NOT NULL,
  withdrawn_at text
);

CREATE TABLE IF NOT EXISTS bucket_revisions (
  bucket_id text PRIMARY KEY REFERENCES buckets(id) ON DELETE CASCADE,
  household_id text NOT NULL,
  version integer NOT NULL,
  updated_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS bucket_policies (
  id text PRIMARY KEY,
  household_id text NOT NULL,
  bucket_id text NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
  effective_period text NOT NULL,
  rollover text NOT NULL,
  rollover_cap_minor bigint,
  created_at text NOT NULL,
  UNIQUE (bucket_id, effective_period)
);

CREATE TABLE IF NOT EXISTS fill_templates (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  name text NOT NULL,
  cadence text,
  custom_days integer,
  start_date text NOT NULL,
  end_date text,
  next_date text,
  time_zone text NOT NULL,
  paused integer NOT NULL DEFAULT 0,
  shortfall_policy text NOT NULL,
  sweep_bucket_id text,
  created_by text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  archived integer NOT NULL DEFAULT 0,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS fill_lines (
  id text PRIMARY KEY,
  template_id text NOT NULL REFERENCES fill_templates(id) ON DELETE CASCADE,
  household_id text NOT NULL,
  bucket_id text NOT NULL,
  mode text NOT NULL,
  amount_minor bigint,
  percent_bps integer,
  priority integer NOT NULL,
  source_bucket_id text
);

CREATE TABLE IF NOT EXISTS fill_occurrences (
  id text PRIMARY KEY,
  template_id text NOT NULL,
  household_id text NOT NULL,
  occurrence_key text NOT NULL,
  status text NOT NULL,
  allocated_minor bigint NOT NULL DEFAULT 0,
  shortfall_minor bigint NOT NULL DEFAULT 0,
  detail_json text NOT NULL DEFAULT '{}',
  error text,
  attempt integer NOT NULL DEFAULT 0,
  created_at text NOT NULL,
  finished_at text,
  UNIQUE (household_id, occurrence_key)
);

CREATE TABLE IF NOT EXISTS balance_snapshots (
  id text PRIMARY KEY,
  household_id text NOT NULL,
  account_id text NOT NULL,
  date text NOT NULL,
  balance_minor bigint NOT NULL,
  source text NOT NULL
);

CREATE TABLE IF NOT EXISTS roadmap_order (
  household_id text NOT NULL,
  item_id text NOT NULL,
  label text NOT NULL,
  sort integer NOT NULL,
  PRIMARY KEY (household_id, item_id)
);

CREATE TABLE IF NOT EXISTS income_sources (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL,
  owner_user_id text,
  account_id text NOT NULL,
  amount_minor bigint NOT NULL,
  amount_max_minor bigint,
  cadence text NOT NULL,
  custom_interval integer,
  anchor_day integer,
  twice_day_a integer,
  twice_day_b integer,
  start_date text NOT NULL,
  end_date text,
  paused integer NOT NULL DEFAULT 0,
  archived integer NOT NULL DEFAULT 0,
  notes text,
  version integer NOT NULL DEFAULT 1,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS income_dates (
  source_id text NOT NULL REFERENCES income_sources(id) ON DELETE CASCADE,
  expected_date text NOT NULL,
  amount_minor bigint NOT NULL,
  amount_max_minor bigint,
  note text,
  PRIMARY KEY (source_id, expected_date)
);

CREATE TABLE IF NOT EXISTS income_exceptions (
  source_id text NOT NULL REFERENCES income_sources(id) ON DELETE CASCADE,
  exception_date text NOT NULL,
  PRIMARY KEY (source_id, exception_date)
);

CREATE TABLE IF NOT EXISTS income_occurrences (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  source_id text NOT NULL REFERENCES income_sources(id) ON DELETE CASCADE,
  occurrence_key text NOT NULL,
  expected_date text NOT NULL,
  status text NOT NULL,
  expected_amount_minor bigint NOT NULL,
  revised_date text,
  revised_amount_minor bigint,
  received_date text,
  received_amount_minor bigint,
  remaining_minor bigint,
  delayed_until text,
  transaction_id text,
  extra_transaction_id text,
  note text,
  client_op_id text,
  settle_op_id text,
  scope text,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  UNIQUE (household_id, occurrence_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS income_occurrence_op_idx ON income_occurrences (household_id, client_op_id) WHERE client_op_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS income_occurrence_settle_idx ON income_occurrences (household_id, settle_op_id) WHERE settle_op_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS bill_import_drafts (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  account_id text REFERENCES accounts(id) ON DELETE CASCADE,
  preview_json text NOT NULL,
  result_json text,
  fingerprint text,
  created_at text NOT NULL,
  expires_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS bill_import_drafts_owner ON bill_import_drafts(user_id,created_at);
CREATE TABLE IF NOT EXISTS schedule_import_details (
  schedule_id text PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
  details_json text NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_details (
  schedule_id text PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
  anchor_day integer,
  twice_day_a integer,
  twice_day_b integer,
  custom_weeks integer,
  end_date text,
  exceptions_json text NOT NULL DEFAULT '[]',
  reserved integer NOT NULL DEFAULT 0,
  archived integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS loan_scenarios (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  account_id text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL,
  balance_minor bigint NOT NULL,
  balance_date text NOT NULL,
  apr_bps integer NOT NULL,
  payment_minor bigint NOT NULL,
  extra_minor bigint NOT NULL DEFAULT 0,
  start_date text NOT NULL,
  frequency text NOT NULL DEFAULT 'monthly',
  interest_method text NOT NULL DEFAULT 'monthly_nominal',
  refinance_json text,
  archived integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  created_by text,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS loan_scenarios_household_idx ON loan_scenarios (household_id, archived);

CREATE TABLE IF NOT EXISTS loan_scenario_events (
  id text PRIMARY KEY,
  scenario_id text NOT NULL REFERENCES loan_scenarios(id) ON DELETE CASCADE,
  month_index integer NOT NULL,
  extra_one_time_minor bigint,
  apr_bps integer,
  payment_minor bigint,
  holiday integer NOT NULL DEFAULT 0,
  label text
);

CREATE TABLE IF NOT EXISTS loan_scenario_audit (
  id text PRIMARY KEY,
  scenario_id text NOT NULL,
  household_id text NOT NULL,
  actor_id text,
  action text NOT NULL,
  detail text,
  version integer NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS onboarding_states (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  step text NOT NULL,
  completed_json text NOT NULL DEFAULT '[]',
  skipped_json text NOT NULL DEFAULT '[]',
  draft_json text NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  finished_at text,
  updated_at text NOT NULL,
  PRIMARY KEY (user_id, household_id)
);

CREATE TABLE IF NOT EXISTS receipt_drafts (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  attachment_id text NOT NULL UNIQUE REFERENCES attachments(id) ON DELETE CASCADE,
  status text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  engine text,
  source_kind text,
  raw_text text,
  fields_json text NOT NULL DEFAULT '{}',
  confidence double precision,
  confidence_note text,
  user_edited integer NOT NULL DEFAULT 0,
  transaction_id text,
  op_id text,
  error text,
  content_sha256 text NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS receipt_drafts_hash ON receipt_drafts (household_id, content_sha256);

CREATE TABLE IF NOT EXISTS onboarding_keys (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  setup_key text NOT NULL,
  resource_id text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY (household_id, user_id, kind, setup_key)
);

CREATE TABLE IF NOT EXISTS provider_transaction_ids (
  household_id text NOT NULL,
  external_id text NOT NULL,
  transaction_id text NOT NULL,
  PRIMARY KEY (household_id, external_id)
);

CREATE TABLE IF NOT EXISTS oidc_pending (
  id text PRIMARY KEY,
  user_id text,
  token_hash text NOT NULL,
  purpose text NOT NULL,
  issuer text,
  subject text,
  email text,
  return_path text,
  expires_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS delivery_attempts (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  channel text NOT NULL,
  status text NOT NULL,
  detail text NOT NULL,
  created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS message_enrollments (
  user_id text NOT NULL,
  channel text NOT NULL,
  consented_at text,
  opted_out_at text,
  destination_label text NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, channel)
);

CREATE TABLE IF NOT EXISTS learning_steps (
  user_id text NOT NULL,
  item_id text NOT NULL,
  kind text NOT NULL,
  step integer NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (user_id, item_id)
);

CREATE TABLE IF NOT EXISTS support_attachments (
  id text PRIMARY KEY,
  ticket_id text NOT NULL,
  user_id text NOT NULL,
  filename text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL,
  body text NOT NULL,
  created_at text NOT NULL
);

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS category_estimate_basis text;

CREATE TABLE IF NOT EXISTS statement_periods (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  start_date text NOT NULL, end_date text NOT NULL, closing_minor bigint NOT NULL,
  PRIMARY KEY (account_id,end_date)
);
ALTER TABLE statement_periods ADD COLUMN IF NOT EXISTS deposits_minor bigint;
ALTER TABLE statement_periods ADD COLUMN IF NOT EXISTS withdrawals_minor bigint;
ALTER TABLE statement_periods ADD COLUMN IF NOT EXISTS transaction_count integer;
CREATE TABLE IF NOT EXISTS account_lifetimes (
  account_id text PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  opened text, closed text
);
CREATE TABLE IF NOT EXISTS catch_up_plans (
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  terms_json text NOT NULL, version integer NOT NULL,
  PRIMARY KEY (account_id,user_id)
);
CREATE TABLE IF NOT EXISTS planning_workspaces (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_user_id text REFERENCES users(id) ON DELETE SET NULL,
  expires_on text,
  kind text NOT NULL,
  title text NOT NULL,
  payload_json text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS planning_workspaces_owner ON planning_workspaces(household_id,space_id,owner_user_id);
CREATE INDEX IF NOT EXISTS planning_workspaces_recipient ON planning_workspaces(household_id,recipient_user_id,expires_on);
CREATE TABLE IF NOT EXISTS service_contact_requests (
  id text PRIMARY KEY,
  case_id text NOT NULL REFERENCES planning_workspaces(id) ON DELETE CASCADE,
  operation_id text NOT NULL,
  operation_hash text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  recipient text NOT NULL,
  provider text NOT NULL,
  intent text NOT NULL,
  currency text NOT NULL,
  message text NOT NULL,
  account_reference text NOT NULL,
  mail_id text NOT NULL REFERENCES outbox(id) ON DELETE CASCADE,
  sent_at text NOT NULL,
  expires_at text NOT NULL,
  canceled_at text,
  answered_at text,
  response_json text,
  UNIQUE(case_id,operation_id)
);
ALTER TABLE service_contact_requests ADD COLUMN IF NOT EXISTS offer_request_id text;
ALTER TABLE service_contact_requests ADD COLUMN IF NOT EXISTS sealed_service_address text;
ALTER TABLE service_contact_requests ADD COLUMN IF NOT EXISTS staff_review boolean NOT NULL DEFAULT false;
ALTER TABLE service_contact_requests ADD COLUMN IF NOT EXISTS provider_reply_email text;
CREATE UNIQUE INDEX IF NOT EXISTS service_contact_offer_acceptance ON service_contact_requests(offer_request_id)
  WHERE offer_request_id IS NOT NULL AND canceled_at IS NULL;
CREATE TABLE IF NOT EXISTS legal_document_cases (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  jurisdiction text NOT NULL,
  tax_year integer,
  document_type text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  revision integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  updated_at text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS legal_one_return_per_authority ON legal_document_cases(household_id,space_id,owner_user_id,jurisdiction,tax_year)
  WHERE kind='tax';
ALTER TABLE legal_document_cases ADD COLUMN IF NOT EXISTS sealed_checklist text;
ALTER TABLE legal_document_cases ADD COLUMN IF NOT EXISTS sealed_preparation text;
CREATE TABLE IF NOT EXISTS legal_document_revisions (
  case_id text NOT NULL REFERENCES legal_document_cases(id) ON DELETE CASCADE,
  revision integer NOT NULL,
  purpose text NOT NULL,
  filename text NOT NULL,
  media_type text NOT NULL,
  encrypted_payload text NOT NULL,
  sha256 text NOT NULL,
  byte_count integer NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY(case_id,revision)
);
CREATE TABLE IF NOT EXISTS legal_document_events (
  case_id text NOT NULL REFERENCES legal_document_cases(id) ON DELETE CASCADE,
  version integer NOT NULL,
  status text NOT NULL,
  document_revision integer,
  date text NOT NULL,
  detail text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY(case_id,version)
);
CREATE TABLE IF NOT EXISTS tax_filing_attempts (
  id text PRIMARY KEY,
  case_id text NOT NULL REFERENCES legal_document_cases(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  status text NOT NULL CHECK(status IN ('pending','claimed','submitted','accepted','rejected','closed')),
  provider_ref text,
  sealed_worksheet text,
  created_at text NOT NULL,
  expires_at text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS tax_filing_one_active_attempt ON tax_filing_attempts(case_id)
  WHERE status IN ('pending','claimed','submitted');
CREATE TABLE IF NOT EXISTS tax_filing_partner_events (
  attempt_id text NOT NULL REFERENCES tax_filing_attempts(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  digest text NOT NULL,
  PRIMARY KEY(attempt_id,event_id)
);
CREATE TABLE IF NOT EXISTS estate_witness_requests (
  id text PRIMARY KEY,
  case_id text NOT NULL,
  revision integer NOT NULL,
  witness_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  signed_on text NOT NULL,
  requested_at text NOT NULL,
  expires_at text NOT NULL,
  answered_at text,
  decision text CHECK(decision IN ('confirmed','declined')),
  withdrawn_at text,
  FOREIGN KEY(case_id,revision) REFERENCES legal_document_revisions(case_id,revision) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS estate_witness_open_request ON estate_witness_requests(case_id,revision,witness_user_id)
  WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS estate_witness_inbox ON estate_witness_requests(witness_user_id,expires_at);
ALTER TABLE estate_witness_requests ADD COLUMN IF NOT EXISTS contact_code_hash text;
CREATE TABLE IF NOT EXISTS estate_witness_codes (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash text UNIQUE NOT NULL,
  expires_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS external_bank_payments (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  op_id text NOT NULL,
  fingerprint text NOT NULL,
  environment text NOT NULL,
  kind text NOT NULL,
  goal_id text,
  source_key text NOT NULL,
  destination_key text NOT NULL,
  binding_hash text NOT NULL,
  bank_labels_json text NOT NULL,
  amount_minor bigint NOT NULL,
  due_date text NOT NULL,
  description text NOT NULL,
  authorized_at text NOT NULL,
  status text NOT NULL,
  provider_id text,
  dispatch_at text,
  lease_until text,
  checked_at text,
  issue text,
  cash_transaction_id text UNIQUE REFERENCES transactions(id) ON DELETE SET NULL,
  UNIQUE(user_id,household_id,op_id),
  UNIQUE(environment,provider_id)
);
CREATE INDEX IF NOT EXISTS external_bank_payments_due ON external_bank_payments(status,due_date,lease_until);
CREATE TABLE IF NOT EXISTS encrypted_workspace_vaults (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  version integer NOT NULL,
  envelope text,
  updated_at text NOT NULL,
  PRIMARY KEY(user_id,household_id,space_id)
);
CREATE TABLE IF NOT EXISTS encrypted_ledger_copies (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  version integer NOT NULL,
  envelope text,
  updated_at text NOT NULL,
  PRIMARY KEY(user_id,household_id,space_id)
);
CREATE TABLE IF NOT EXISTS encrypted_shared_ledgers (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  version integer NOT NULL,
  envelope text,
  updated_at text NOT NULL,
  PRIMARY KEY(household_id,space_id)
);
ALTER TABLE encrypted_shared_ledgers ADD COLUMN IF NOT EXISTS primary_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE encrypted_shared_ledgers ADD COLUMN IF NOT EXISTS migrated_at text;
ALTER TABLE encrypted_shared_ledgers ADD COLUMN IF NOT EXISTS migration_source_proof text;
CREATE TABLE IF NOT EXISTS credit_report_reviews (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  bureau text NOT NULL,
  report_date text NOT NULL,
  sealed_snapshot text NOT NULL,
  created_at text NOT NULL,
  UNIQUE(user_id,household_id,space_id,bureau,report_date)
);
CREATE TABLE IF NOT EXISTS credit_monitoring_enrollments (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  challenge_hash text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('pending','active','closed')),
  created_at text NOT NULL,
  expires_at text NOT NULL,
  enrolled_at text,
  email_alerts boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS credit_monitoring_open ON credit_monitoring_enrollments(user_id,household_id,space_id)
  WHERE status IN ('active','pending');
CREATE TABLE IF NOT EXISTS credit_monitoring_events (
  enrollment_id text NOT NULL REFERENCES credit_monitoring_enrollments(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  digest text NOT NULL,
  bureau text,
  event_date text,
  alert text,
  mail_id text REFERENCES outbox(id) ON DELETE SET NULL,
  created_at text NOT NULL,
  PRIMARY KEY(enrollment_id,event_id)
);
CREATE TABLE IF NOT EXISTS credit_monitoring_reports (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  enrollment_id text REFERENCES credit_monitoring_enrollments(id) ON DELETE CASCADE,
  source text NOT NULL CHECK(source IN ('partner','manual')),
  bureau text NOT NULL CHECK(bureau IN ('Equifax','Experian','TransUnion')),
  report_date text NOT NULL,
  sealed_details text NOT NULL,
  created_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS credit_monitoring_report_scope ON credit_monitoring_reports(user_id,household_id,space_id,report_date DESC);
CREATE TABLE IF NOT EXISTS lithic_card_activity (
  mode text NOT NULL CHECK (mode IN ('sandbox','production')),
  token text NOT NULL,
  card_key text NOT NULL,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bucket_id text NOT NULL,
  requested_minor bigint NOT NULL DEFAULT 0,
  approved boolean,
  status text,
  hold_minor bigint NOT NULL DEFAULT 0,
  settlement_minor bigint NOT NULL DEFAULT 0,
  created_at text NOT NULL,
  updated_at text,
  transaction_id text REFERENCES transactions(id) ON DELETE SET NULL,
  PRIMARY KEY(mode,token),
  UNIQUE(mode,transaction_id)
);
CREATE INDEX IF NOT EXISTS lithic_envelope_activity ON lithic_card_activity(mode,household_id,space_id,bucket_id);
CREATE TABLE IF NOT EXISTS lithic_envelope_cards (
  mode text NOT NULL CHECK (mode IN ('sandbox','production')),
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  issuer_account text NOT NULL,
  issue_token text NOT NULL UNIQUE,
  card_token text,
  bucket_id text NOT NULL,
  max_minor integer NOT NULL,
  terms_url text NOT NULL,
  terms_revision text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY(mode,user_id,household_id,space_id),
  UNIQUE(mode,issuer_account),
  UNIQUE(mode,card_token)
);
CREATE TABLE IF NOT EXISTS lithic_envelope_funding (
  mode text NOT NULL,
  token text NOT NULL,
  user_id text NOT NULL,
  household_id text NOT NULL,
  space_id text NOT NULL,
  financial_account text NOT NULL,
  bank_account text NOT NULL,
  amount_minor integer NOT NULL,
  status text NOT NULL DEFAULT 'UNCONFIRMED',
  created_at text NOT NULL,
  submitted_at text,
  issuer_updated_at text,
  PRIMARY KEY(mode,token),
  FOREIGN KEY(mode,user_id,household_id,space_id) REFERENCES lithic_envelope_cards(mode,user_id,household_id,space_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS lithic_envelope_funding_scope ON lithic_envelope_funding(mode,user_id,household_id,space_id,created_at);
CREATE TABLE IF NOT EXISTS encrypted_vault_access (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  reset_hash text NOT NULL,
  PRIMARY KEY(user_id,household_id,space_id)
);
CREATE TABLE IF NOT EXISTS encrypted_vault_devices (
  user_id text NOT NULL,
  household_id text NOT NULL,
  space_id text NOT NULL,
  session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  label text NOT NULL,
  requested_at text NOT NULL,
  approved_at text,
  revoked_at text,
  pairing_hash text,
  PRIMARY KEY(user_id,household_id,space_id,session_id),
  FOREIGN KEY(user_id,household_id,space_id) REFERENCES encrypted_vault_access(user_id,household_id,space_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS encrypted_bank_devices (
  id text PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  user_id text NOT NULL,
  household_id text NOT NULL,
  space_id text NOT NULL,
  session_id text NOT NULL,
  label text NOT NULL,
  created_at text NOT NULL,
  expires_at text NOT NULL,
  revoked_at text,
  FOREIGN KEY(user_id,household_id,space_id,session_id)
    REFERENCES encrypted_vault_devices(user_id,household_id,space_id,session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS encrypted_bank_device_scope ON encrypted_bank_devices(household_id,space_id);
CREATE TABLE IF NOT EXISTS issuer_authorization_reviews (
  authorization_id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bucket_id text NOT NULL,
  card_key text NOT NULL,
  amount_minor bigint NOT NULL,
  approved boolean NOT NULL,
  reason text NOT NULL,
  created_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS issuer_authorization_envelope ON issuer_authorization_reviews(household_id,space_id,bucket_id,created_at);
CREATE TABLE IF NOT EXISTS issuer_authorization_states (
  authorization_id text PRIMARY KEY REFERENCES issuer_authorization_reviews(authorization_id) ON DELETE CASCADE,
  status text NOT NULL,
  provider_approved boolean NOT NULL,
  remaining_minor bigint NOT NULL,
  event_time bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS issuer_test_transactions (
  transaction_id text PRIMARY KEY,
  authorization_id text NOT NULL REFERENCES issuer_authorization_reviews(authorization_id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('capture','refund')),
  amount_minor bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS issuer_test_transactions_authorization ON issuer_test_transactions(authorization_id);
CREATE TABLE IF NOT EXISTS issuer_test_unmatched_settlements (
  transaction_id text PRIMARY KEY,
  authorization_id text,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bucket_id text NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
  card_key text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('capture','refund')),
  amount_minor bigint NOT NULL,
  settled_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS issuer_test_unmatched_envelope ON issuer_test_unmatched_settlements(household_id,space_id,bucket_id);
CREATE TABLE IF NOT EXISTS credit_review_schedules (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  bureau text NOT NULL,
  first_due text NOT NULL,
  interval_days integer NOT NULL CHECK(interval_days BETWEEN 7 AND 366),
  PRIMARY KEY(user_id,household_id,space_id,bureau)
);
ALTER TABLE credit_review_schedules ADD COLUMN IF NOT EXISTS email_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE credit_review_schedules ADD COLUMN IF NOT EXISTS emailed_due text;
ALTER TABLE credit_review_schedules ADD COLUMN IF NOT EXISTS reminder_mail_id text REFERENCES outbox(id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS external_bank_payment_events (
  id text PRIMARY KEY,
  payment_id text NOT NULL REFERENCES external_bank_payments(id) ON DELETE CASCADE,
  status text NOT NULL,
  created_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS financial_read_keys (
  id text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  owner_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  label text NOT NULL,
  scopes_json text NOT NULL,
  expires_at text NOT NULL,
  created_at text NOT NULL,
  last_used_at text
);
CREATE INDEX IF NOT EXISTS financial_read_keys_owner ON financial_read_keys(household_id,owner_id,space_id);
CREATE TABLE IF NOT EXISTS invoice_deliveries (
  invoice_id text NOT NULL REFERENCES planning_workspaces(id) ON DELETE CASCADE,
  operation_id text NOT NULL,
  mail_id text NOT NULL REFERENCES outbox(id) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  created_at text NOT NULL,
  PRIMARY KEY(invoice_id,operation_id)
);
CREATE TABLE IF NOT EXISTS invoice_deposits (
  invoice_id text NOT NULL REFERENCES planning_workspaces(id) ON DELETE CASCADE,
  transaction_id text PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS invoice_processor_receipts (
  household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  processor text NOT NULL,
  receipt_id text NOT NULL,
  invoice_id text NOT NULL REFERENCES planning_workspaces(id) ON DELETE CASCADE,
  payment_key text NOT NULL,
  PRIMARY KEY(household_id,processor,receipt_id),
  UNIQUE(invoice_id,payment_key)
);
CREATE TABLE IF NOT EXISTS invoice_stripe_tracking (
  invoice_id text PRIMARY KEY REFERENCES planning_workspaces(id) ON DELETE CASCADE,
  hook_id text UNIQUE NOT NULL,
  client_reference text UNIQUE NOT NULL,
  sealed_secret text NOT NULL,
  checkout_url text NOT NULL,
  live boolean NOT NULL,
  payment_intent text,
  review_reason text,
  updated_at text NOT NULL
);
CREATE TABLE IF NOT EXISTS invoice_stripe_events (
  hook_id text NOT NULL REFERENCES invoice_stripe_tracking(hook_id) ON DELETE CASCADE,
  event_id text NOT NULL,
  intent_hash text NOT NULL,
  event_type text NOT NULL,
  received_at text NOT NULL,
  PRIMARY KEY(hook_id,event_id)
);
CREATE TABLE IF NOT EXISTS emergency_handoffs (
  record_id text PRIMARY KEY REFERENCES planning_workspaces(id) ON DELETE CASCADE,
  workspace_version integer NOT NULL,
  generation text NOT NULL,
  recipient_id text NOT NULL,
  approver_a text NOT NULL,
  approver_b text NOT NULL,
  delay_hours integer NOT NULL,
  access_days integer NOT NULL,
  approved_a_at text,
  approved_b_at text,
  release_at text,
  expires_at text,
  received_at text,
  cancelled_at text
);
CREATE TABLE IF NOT EXISTS group_expense_access (
  record_id text NOT NULL REFERENCES planning_workspaces(id) ON DELETE CASCADE,
  household_id text NOT NULL,
  owner_user_id text NOT NULL,
  member_user_id text NOT NULL,
  permission text NOT NULL CHECK(permission IN ('view','edit')),
  PRIMARY KEY(record_id,member_user_id),
  FOREIGN KEY (household_id,owner_user_id) REFERENCES memberships(household_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY (household_id,member_user_id) REFERENCES memberships(household_id,user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS group_expense_access_member ON group_expense_access(household_id,member_user_id);
CREATE TABLE IF NOT EXISTS report_read_tokens (
  id text PRIMARY KEY,
  record_id text NOT NULL REFERENCES planning_workspaces(id) ON DELETE CASCADE,
  record_version integer NOT NULL,
  token_hash text NOT NULL UNIQUE,
  label text NOT NULL,
  created_at text NOT NULL,
  expires_at text NOT NULL,
  last_read_at text
);
CREATE INDEX IF NOT EXISTS report_read_tokens_record ON report_read_tokens(record_id);
CREATE TABLE IF NOT EXISTS recurring_suggestion_dismissals (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  merchant_key text NOT NULL,
  PRIMARY KEY (user_id,space_id,merchant_key)
);
CREATE TABLE IF NOT EXISTS merchant_corrections (
  id text PRIMARY KEY, account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  creator_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, merchant_key text NOT NULL,
  bucket_id text NOT NULL REFERENCES buckets(id), future integer NOT NULL, undone integer NOT NULL DEFAULT 0,
  created_at text NOT NULL, preview_token text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS merchant_future_rule ON merchant_corrections(account_id,merchant_key) WHERE future=1 AND undone=0;
CREATE TABLE IF NOT EXISTS merchant_correction_rows (
  batch_id text NOT NULL REFERENCES merchant_corrections(id) ON DELETE CASCADE,
  transaction_id text NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  split_id text NOT NULL, prior_bucket text, inserted_split integer NOT NULL, removed_estimate integer NOT NULL DEFAULT 0,
  applied_version integer NOT NULL, PRIMARY KEY (batch_id,transaction_id)
);


-- User-scoped monthly budget tracker. It stores plans, never ledger entries.
CREATE TABLE IF NOT EXISTS monthly_budget_plans (
 user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 household_id text NOT NULL REFERENCES households(id) ON DELETE CASCADE,
 space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
 month text NOT NULL,
 version integer NOT NULL DEFAULT 1,
 payload_json text NOT NULL,
 updated_at text NOT NULL,
 PRIMARY KEY (user_id, household_id, space_id, month)
);

CREATE TABLE IF NOT EXISTS plaid_sync_targets (
 id text PRIMARY KEY,
 connection_id text NOT NULL REFERENCES plaid_connections(id) ON DELETE CASCADE,
 external_account_id text NOT NULL,
 account_id text NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
 space_id text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
 next_attempt_at text NOT NULL,
 last_attempt_at text,
 last_success_at text,
 latest_posted text,
 latest_pending text,
 pending_count integer NOT NULL DEFAULT 0,
 imported_count integer NOT NULL DEFAULT 0,
 held_count integer NOT NULL DEFAULT 0,
 last_error text,
 UNIQUE(connection_id,external_account_id)
);
CREATE INDEX IF NOT EXISTS plaid_sync_due ON plaid_sync_targets(next_attempt_at);
-- A held item is not a ledger entry; retain it after the provider lookback expires.
CREATE TABLE IF NOT EXISTS plaid_sync_held (
 target_id text NOT NULL REFERENCES plaid_sync_targets(id) ON DELETE CASCADE,
 provider_id text NOT NULL,
 row_json text NOT NULL,
 posted_date text NOT NULL,
 first_seen_at text NOT NULL,
 last_seen_at text NOT NULL,
 dismissed_at text,
 PRIMARY KEY(target_id,provider_id)
);
CREATE INDEX IF NOT EXISTS plaid_sync_held_review ON plaid_sync_held(target_id,posted_date DESC);

CREATE TABLE IF NOT EXISTS plaid_sync_discovery (
 connection_id text PRIMARY KEY REFERENCES plaid_connections(id) ON DELETE CASCADE,
 next_attempt_at text NOT NULL, last_success_at text, last_error text
);
CREATE TABLE IF NOT EXISTS plaid_sync_disabled (
 connection_id text NOT NULL REFERENCES plaid_connections(id) ON DELETE CASCADE,
 external_account_id text NOT NULL, PRIMARY KEY(connection_id,external_account_id)
);
