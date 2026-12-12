-- MVP پلتفرم مدیریت و نمایش نرخ صرافی — اسکیمای اولیه
-- مبالغ پولی به صورت عدد صحیح با مقیاس ۱۰^۴ (چهار رقم اعشار) ذخیره می‌شوند (money.ts).

-- ---------- تنظیمات ----------
CREATE TABLE app_setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ---------- اقلام و واحدها ----------
CREATE TABLE item (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('fiat','crypto','gold','unit')),
  code TEXT NOT NULL UNIQUE,
  name_fa TEXT NOT NULL,
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  supports_buy_sell BIGINT NOT NULL DEFAULT 1 CHECK (supports_buy_sell IN (0,1)),
  created_at TEXT NOT NULL
);

CREATE TABLE item_unit (
  id BIGSERIAL PRIMARY KEY,
  item_id BIGINT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name_fa TEXT NOT NULL,
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  UNIQUE (item_id, code)
);

-- ---------- جغرافیا (D-01) ----------
CREATE TABLE country (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name_fa TEXT NOT NULL,
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1))
);

CREATE TABLE region (
  id BIGSERIAL PRIMARY KEY,
  country_id BIGINT NOT NULL REFERENCES country(id),
  code TEXT NOT NULL,
  name_fa TEXT NOT NULL,
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  UNIQUE (country_id, code)
);

CREATE TABLE city (
  id BIGSERIAL PRIMARY KEY,
  country_id BIGINT NOT NULL REFERENCES country(id),
  region_id BIGINT REFERENCES region(id),
  code TEXT NOT NULL,
  name_fa TEXT NOT NULL,
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  UNIQUE (country_id, code)
);

-- ارتباط چندبه‌چند ارز فیات و کشور، مستقل از بازار
CREATE TABLE fiat_item_country (
  item_id BIGINT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  country_id BIGINT NOT NULL REFERENCES country(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, country_id)
);

-- ---------- بازار ----------
CREATE TABLE market (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name_fa TEXT NOT NULL,
  geo_level TEXT NOT NULL CHECK (geo_level IN ('country','region','city')),
  country_id BIGINT NOT NULL REFERENCES country(id),
  region_id BIGINT REFERENCES region(id),
  city_id BIGINT REFERENCES city(id),
  default_quote_item_id BIGINT REFERENCES item(id),
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  external_visible BIGINT NOT NULL DEFAULT 0 CHECK (external_visible IN (0,1)),
  created_at TEXT NOT NULL,
  CHECK (
    (geo_level = 'country' AND region_id IS NULL AND city_id IS NULL) OR
    (geo_level = 'region'  AND region_id IS NOT NULL AND city_id IS NULL) OR
    (geo_level = 'city'    AND city_id IS NOT NULL)
  )
);

-- ---------- نرخ نقدی ----------
-- cash_rate = جریان منطقی نرخ؛ کلید یکتا با D-01 و O-01 سازگار است.
CREATE TABLE cash_rate (
  id BIGSERIAL PRIMARY KEY,
  item_id BIGINT NOT NULL REFERENCES item(id),
  market_id BIGINT NOT NULL REFERENCES market(id),
  unit_id BIGINT NOT NULL REFERENCES item_unit(id),
  quote_item_id BIGINT NOT NULL REFERENCES item(id),
  rate_type TEXT NOT NULL CHECK (rate_type IN ('buy','sell')),
  external_visible BIGINT NOT NULL DEFAULT 0 CHECK (external_visible IN (0,1)),
  current_version_id BIGINT,
  created_by BIGINT,
  created_at TEXT NOT NULL,
  UNIQUE (item_id, market_id, unit_id, quote_item_id, rate_type)
);

CREATE TABLE cash_rate_version (
  id BIGSERIAL PRIMARY KEY,
  rate_id BIGINT NOT NULL REFERENCES cash_rate(id) ON DELETE CASCADE,
  version_number BIGINT NOT NULL,
  base_amount BIGINT NOT NULL CHECK (base_amount > 0),
  price BIGINT NOT NULL CHECK (price > 0),
  status TEXT NOT NULL CHECK (status IN ('draft','pending','published','returned','superseded','rejected')),
  supersedes_id BIGINT REFERENCES cash_rate_version(id),
  change_reason TEXT,
  created_by BIGINT NOT NULL,
  created_at TEXT NOT NULL,
  submitted_by BIGINT,
  submitted_at TEXT,
  approved_at TEXT,
  published_by BIGINT,
  published_at TEXT,
  publish_method TEXT CHECK (publish_method IN ('normal','direct')),
  direct_reason TEXT,
  UNIQUE (rate_id, version_number)
);

CREATE UNIQUE INDEX ux_cash_version_published ON cash_rate_version(rate_id) WHERE status = 'published';
CREATE UNIQUE INDEX ux_cash_version_pending   ON cash_rate_version(rate_id) WHERE status = 'pending';

CREATE TABLE transfer_route (
  id BIGSERIAL PRIMARY KEY,
  source_item_id BIGINT NOT NULL REFERENCES item(id),
  source_market_id BIGINT NOT NULL REFERENCES market(id),
  dest_item_id BIGINT NOT NULL REFERENCES item(id),
  dest_market_id BIGINT NOT NULL REFERENCES market(id),
  external_visible BIGINT NOT NULL DEFAULT 0 CHECK (external_visible IN (0,1)),
  current_fee_version_id BIGINT,
  created_by BIGINT,
  created_at TEXT NOT NULL,
  UNIQUE (source_item_id, source_market_id, dest_item_id, dest_market_id)
);

CREATE TABLE transfer_fee_version (
  id BIGSERIAL PRIMARY KEY,
  route_id BIGINT NOT NULL REFERENCES transfer_route(id) ON DELETE CASCADE,
  version_number BIGINT NOT NULL,
  fee_type TEXT NOT NULL CHECK (fee_type IN ('fixed','percent')),
  fixed_amount BIGINT CHECK (fixed_amount IS NULL OR fixed_amount > 0),
  fee_currency_item_id BIGINT REFERENCES item(id),
  percent_bp BIGINT CHECK (percent_bp IS NULL OR (percent_bp >= 0 AND percent_bp <= 10000)),
  percent_base TEXT CHECK (percent_base IS NULL OR percent_base = 'source_send_amount'),
  status TEXT NOT NULL CHECK (status IN ('draft','pending','published','returned','superseded','rejected')),
  supersedes_id BIGINT REFERENCES transfer_fee_version(id),
  change_reason TEXT,
  created_by BIGINT NOT NULL,
  created_at TEXT NOT NULL,
  submitted_by BIGINT,
  submitted_at TEXT,
  approved_at TEXT,
  published_by BIGINT,
  published_at TEXT,
  publish_method TEXT CHECK (publish_method IN ('normal','direct')),
  direct_reason TEXT,
  UNIQUE (route_id, version_number),
  CHECK (
    (fee_type = 'fixed'   AND fixed_amount IS NOT NULL AND fee_currency_item_id IS NOT NULL
                          AND percent_bp IS NULL AND percent_base IS NULL) OR
    (fee_type = 'percent' AND percent_bp IS NOT NULL AND percent_base IS NOT NULL
                          AND fixed_amount IS NULL AND fee_currency_item_id IS NULL)
  )
);

CREATE UNIQUE INDEX ux_fee_version_published ON transfer_fee_version(route_id) WHERE status = 'published';
CREATE UNIQUE INDEX ux_fee_version_pending   ON transfer_fee_version(route_id) WHERE status = 'pending';

-- صف مشترک تأیید (D-05)
CREATE TABLE approval_request (
  id BIGSERIAL PRIMARY KEY,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('cash_rate','transfer_fee')),
  entity_id BIGINT NOT NULL,
  version_id BIGINT NOT NULL,
  submitted_by BIGINT NOT NULL,
  submitted_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','returned','superseded')),
  decided_by BIGINT,
  decided_at TEXT,
  decision_reason TEXT,
  UNIQUE (entity_kind, version_id)
);

CREATE INDEX ix_approval_pending ON approval_request(status, submitted_at);

-- ---------- حساب‌ها و مجوزها ----------
CREATE TABLE app_user (
  id BIGSERIAL PRIMARY KEY,
  username TEXT UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT,
  mobile TEXT UNIQUE,
  email TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','disabled')),
  is_active BIGINT NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL,
  disabled_at TEXT,
  disabled_reason TEXT
);

CREATE TABLE user_identity (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('password','mobile','google')),
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (provider, subject)
);

CREATE TABLE role (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name_fa TEXT NOT NULL,
  is_system BIGINT NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
  scope_mode TEXT NOT NULL DEFAULT 'granted' CHECK (scope_mode IN ('all','granted')),
  created_at TEXT NOT NULL
);

CREATE TABLE permission (
  code TEXT PRIMARY KEY,
  name_fa TEXT NOT NULL,
  category TEXT NOT NULL
);

CREATE TABLE role_permission (
  role_id BIGINT NOT NULL REFERENCES role(id) ON DELETE CASCADE,
  permission_code TEXT NOT NULL REFERENCES permission(code) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_code)
);

CREATE TABLE user_role (
  user_id BIGINT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  role_id BIGINT NOT NULL REFERENCES role(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);

-- مجوز/محدودیت فردی؛ deny بر allow ارث‌رسیده مقدم است (A-03)
CREATE TABLE user_permission (
  user_id BIGINT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  permission_code TEXT NOT NULL REFERENCES permission(code) ON DELETE CASCADE,
  effect TEXT NOT NULL CHECK (effect IN ('allow','deny')),
  reason TEXT,
  granted_by BIGINT,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (user_id, permission_code)
);

-- دامنه دسترسی: allow-list؛ نبودِ ردیف یعنی دسترسی نیست (D-09). can_view=0 محدودیت صریح است.
CREATE TABLE user_scope (
  user_id BIGINT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('market','route')),
  scope_id BIGINT NOT NULL,
  can_view BIGINT NOT NULL DEFAULT 1 CHECK (can_view IN (0,1)),
  is_external BIGINT NOT NULL DEFAULT 0 CHECK (is_external IN (0,1)),
  granted_by BIGINT,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (user_id, scope_type, scope_id)
);

CREATE TABLE invitation (
  id BIGSERIAL PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  mobile TEXT,
  email TEXT,
  role_code TEXT,
  invited_by BIGINT,
  created_at TEXT NOT NULL,
  accepted_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','accepted','revoked'))
);

CREATE TABLE session (
  id BIGSERIAL PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  user_id BIGINT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  ip TEXT,
  user_agent TEXT
);

CREATE TABLE otp_code (
  id BIGSERIAL PRIMARY KEY,
  mobile TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  attempts BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- جلوگیری از ثبت تکراری در اثر لمس دوباره دکمه یا قطع اینترنت
CREATE TABLE idempotency (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE audit_event (
  id BIGSERIAL PRIMARY KEY,
  at TEXT NOT NULL,
  actor_id BIGINT,
  action TEXT NOT NULL,
  entity_kind TEXT,
  entity_id BIGINT,
  method TEXT,
  reason TEXT,
  details TEXT,
  ip TEXT
);

CREATE INDEX ix_audit_entity ON audit_event(entity_kind, entity_id);

-- سنجش زمان‌های پایلوت
CREATE TABLE timing_event (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  user_id BIGINT,
  entity_kind TEXT,
  entity_id BIGINT,
  ref TEXT,
  at TEXT NOT NULL,
  meta TEXT
);

CREATE INDEX ix_timing_name ON timing_event(name, at);
CREATE INDEX ix_timing_ref ON timing_event(ref);
