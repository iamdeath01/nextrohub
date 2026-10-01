CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions(user_id);

CREATE TABLE IF NOT EXISTS games (
  id uuid PRIMARY KEY,
  title text NOT NULL,
  image_url text,
  rights_status text NOT NULL DEFAULT 'pending' CHECK (rights_status IN ('pending', 'cleared', 'revoked')),
  is_demo_free boolean NOT NULL DEFAULT false,
  rights_evidence_url text,
  cleared_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS games_title_idx ON games(lower(title));

CREATE TABLE IF NOT EXISTS machines (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL,
  gpu text NOT NULL,
  cpu text,
  ram_gb integer NOT NULL DEFAULT 0,
  bandwidth_mbps integer NOT NULL DEFAULT 0,
  base_price_per_hour_paise integer NOT NULL DEFAULT 2500 CHECK (base_price_per_hour_paise BETWEEN 1000 AND 5000),
  hosting_enabled boolean NOT NULL DEFAULT false,
  agent_token_hash text,
  last_seen timestamptz,
  latency_ms integer,
  jitter_ms integer,
  packet_loss_pct numeric(5,2),
  reliability numeric(5,2) NOT NULL DEFAULT 100,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS machines_owner_idx ON machines(owner_id);

CREATE TABLE IF NOT EXISTS installations (
  id uuid PRIMARY KEY,
  machine_id uuid NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  game_id uuid NOT NULL REFERENCES games(id),
  type text NOT NULL CHECK (type IN ('executable', 'steam')),
  controller_supported boolean NOT NULL DEFAULT true,
  keyboard_supported boolean NOT NULL DEFAULT true,
  mouse_supported boolean NOT NULL DEFAULT true,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (machine_id, game_id, type)
);
CREATE INDEX IF NOT EXISTS installations_game_idx ON installations(game_id);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL REFERENCES users(id),
  machine_id uuid NOT NULL REFERENCES machines(id),
  installation_id uuid NOT NULL REFERENCES installations(id),
  game_id uuid NOT NULL REFERENCES games(id),
  status text NOT NULL CHECK (status IN ('reserved','payment_confirmed','host_connected','game_launched','player_connected','active','ended','usage_finalized','settled','failed')),
  reserved_minutes integer NOT NULL CHECK (reserved_minutes IN (15,30,60)),
  rate_per_hour_paise integer NOT NULL,
  prepay_amount_paise integer NOT NULL,
  charge_amount_paise integer,
  refund_amount_paise integer,
  host_earnings_paise integer,
  reservation_expires_at timestamptz NOT NULL,
  payment_id text,
  refund_id text,
  active_at timestamptz,
  ended_at timestamptz,
  end_reason text,
  settlement_status text NOT NULL DEFAULT 'none',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_session_per_machine_idx ON sessions(machine_id)
  WHERE status IN ('reserved','payment_confirmed','host_connected','game_launched','player_connected','active');
CREATE INDEX IF NOT EXISTS sessions_player_idx ON sessions(player_id, created_at DESC);
CREATE INDEX IF NOT EXISTS sessions_game_demand_idx ON sessions(game_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payment_orders (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL UNIQUE REFERENCES sessions(id),
  provider text NOT NULL CHECK (provider IN ('razorpay','mock','free')),
  provider_order_id text NOT NULL UNIQUE,
  amount_paise integer NOT NULL,
  status text NOT NULL DEFAULT 'created',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payment_events (
  provider_event_id text PRIMARY KEY,
  event_type text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE TABLE IF NOT EXISTS host_payout_accounts (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  provider text NOT NULL DEFAULT 'razorpay_route',
  linked_account_id text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS earnings (
  session_id uuid PRIMARY KEY REFERENCES sessions(id),
  machine_id uuid NOT NULL REFERENCES machines(id),
  owner_id uuid NOT NULL REFERENCES users(id),
  amount_paise integer NOT NULL CHECK (amount_paise >= 0),
  status text NOT NULL CHECK (status IN ('pending','transferring','transferred','failed','mock')),
  provider_transfer_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
