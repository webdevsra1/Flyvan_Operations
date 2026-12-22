-- Flyvan Operations Platform - Initial D1 Schema

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'supervisor')),
  station TEXT CHECK (station IS NULL OR station IN ('Ottawa', 'Pembroke')),
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS drivers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  driver_code TEXT NOT NULL DEFAULT '',
  station TEXT NOT NULL CHECK (station IN ('Ottawa', 'Pembroke')),
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive', 'Quit', 'Onboarding')),
  address TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  contract TEXT NOT NULL DEFAULT 'Unknown' CHECK (contract IN ('Unknown', 'Yes', 'No')),
  insurance TEXT NOT NULL DEFAULT 'Not added' CHECK (insurance IN ('Not added', 'Added')),
  sin_encrypted TEXT,
  work_declaration_at TEXT,
  work_declaration_text TEXT,
  contracts_emailed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drivers_station_status ON drivers(station, status);

CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  identity_name TEXT,
  identity_code TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invites_driver ON invites(driver_id);

CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  driver_id INTEGER NOT NULL UNIQUE REFERENCES drivers(id) ON DELETE CASCADE,
  invite_token_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  driver_code TEXT NOT NULL,
  address TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  sin_encrypted TEXT,
  work_declaration_at TEXT NOT NULL,
  work_declaration_text TEXT NOT NULL,
  submitted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS driver_vehicles (
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('pending', 'approved')),
  choice TEXT NOT NULL CHECK (choice IN ('own', 'rental')),
  make TEXT,
  model TEXT,
  year INTEGER,
  plate TEXT,
  format TEXT,
  r2_key TEXT,
  PRIMARY KEY (driver_id, stage)
);

CREATE TABLE IF NOT EXISTS licence_photos (
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('pending', 'approved')),
  side TEXT NOT NULL CHECK (side IN ('front', 'back')),
  format TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  PRIMARY KEY (driver_id, stage, side)
);

CREATE TABLE IF NOT EXISTS contract_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'general' CHECK (kind IN ('general', 'rental')),
  sha256 TEXT NOT NULL UNIQUE,
  r2_key TEXT NOT NULL,
  uploaded_at TEXT NOT NULL,
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS invite_contracts (
  invite_token_hash TEXT NOT NULL REFERENCES invites(token_hash) ON DELETE CASCADE,
  document_id INTEGER NOT NULL REFERENCES contract_documents(id),
  personalized_r2_key TEXT,
  personalized_sha256 TEXT,
  PRIMARY KEY (invite_token_hash, document_id)
);

CREATE TABLE IF NOT EXISTS contract_signatures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  document_id INTEGER NOT NULL REFERENCES contract_documents(id),
  invite_token_hash TEXT NOT NULL,
  document_sha256 TEXT NOT NULL,
  personalized_r2_key TEXT NOT NULL,
  signer_name TEXT NOT NULL,
  signed_at TEXT NOT NULL,
  consent_text TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  UNIQUE (invite_token_hash, document_id)
);
CREATE INDEX IF NOT EXISTS idx_contract_signatures_driver ON contract_signatures(driver_id);

CREATE TABLE IF NOT EXISTS fleet (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  station TEXT NOT NULL CHECK (station IN ('Ottawa', 'Pembroke')),
  ownership TEXT NOT NULL CHECK (ownership IN ('Company', 'Rental')),
  vehicle_type TEXT NOT NULL DEFAULT 'Mini' CHECK (vehicle_type IN ('Mini', 'Cargo', 'Electric')),
  make TEXT NOT NULL,
  model TEXT NOT NULL,
  year INTEGER NOT NULL,
  plate TEXT NOT NULL,
  oil_change_km INTEGER,
  registration_format TEXT,
  registration_r2_key TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fleet_mileage (
  van_id INTEGER NOT NULL REFERENCES fleet(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  odometer INTEGER NOT NULL,
  recorded_at TEXT NOT NULL,
  recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (van_id, day)
);

CREATE TABLE IF NOT EXISTS fleet_repairs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  van_id INTEGER NOT NULL REFERENCES fleet(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  odometer INTEGER NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  recorded_at TEXT NOT NULL,
  recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_fleet_repairs_van ON fleet_repairs(van_id, day DESC);

CREATE TABLE IF NOT EXISTS availability (
  day TEXT NOT NULL,
  station TEXT NOT NULL CHECK (station IN ('Ottawa', 'Pembroke')),
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('Unconfirmed', 'Available', 'Unavailable')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, station, driver_id)
);

CREATE TABLE IF NOT EXISTS route_plans (
  day TEXT NOT NULL,
  station TEXT NOT NULL CHECK (station IN ('Ottawa', 'Pembroke')),
  route TEXT NOT NULL,
  wave TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  area TEXT NOT NULL DEFAULT '',
  parcels INTEGER NOT NULL,
  stops INTEGER,
  duration TEXT NOT NULL DEFAULT '',
  average TEXT NOT NULL DEFAULT '',
  pickups INTEGER,
  PRIMARY KEY (day, station, route)
);

CREATE TABLE IF NOT EXISTS routes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  station TEXT NOT NULL CHECK (station IN ('Ottawa', 'Pembroke')),
  route TEXT NOT NULL,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  parcels INTEGER NOT NULL,
  van_id INTEGER REFERENCES fleet(id),
  assigned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (day, station, route)
);

CREATE TABLE IF NOT EXISTS route_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL,
  station TEXT NOT NULL CHECK (station IN ('Ottawa', 'Pembroke')),
  route TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('Split', 'Issue')),
  source_driver_id INTEGER NOT NULL REFERENCES drivers(id),
  recipient_id INTEGER REFERENCES drivers(id),
  recipient_van_id INTEGER REFERENCES fleet(id),
  parcels INTEGER,
  occurred_at TEXT NOT NULL,
  details TEXT NOT NULL,
  recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_route_events_lookup ON route_events(day, station, route);
CREATE INDEX IF NOT EXISTS idx_routes_day_driver ON routes(day, driver_id);
CREATE INDEX IF NOT EXISTS idx_availability_day_driver ON availability(day, driver_id);

CREATE TABLE IF NOT EXISTS dispatch_reviews (
  day TEXT NOT NULL,
  station TEXT NOT NULL CHECK (station IN ('Ottawa', 'Pembroke')),
  confirmed_at TEXT NOT NULL,
  supervisor_name TEXT NOT NULL,
  confirmed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  route_count INTEGER NOT NULL,
  event_count INTEGER NOT NULL,
  PRIMARY KEY (day, station)
);

CREATE TABLE IF NOT EXISTS station_commission (
  station TEXT PRIMARY KEY CHECK (station IN ('Ottawa', 'Pembroke')),
  basis_points INTEGER NOT NULL
);

INSERT OR IGNORE INTO station_commission (station, basis_points) VALUES
  ('Ottawa', 1500),
  ('Pembroke', 1200);

CREATE TABLE IF NOT EXISTS invoice_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  station TEXT NOT NULL CHECK (station IN ('Ottawa', 'Pembroke')),
  week_start TEXT NOT NULL,
  intelcom_cents INTEGER NOT NULL,
  mini_days INTEGER NOT NULL DEFAULT 0,
  cargo_days INTEGER NOT NULL DEFAULT 0,
  electric_days INTEGER NOT NULL DEFAULT 0,
  mini_rate_cents INTEGER NOT NULL DEFAULT 6000,
  cargo_rate_cents INTEGER NOT NULL DEFAULT 7500,
  electric_rate_cents INTEGER NOT NULL DEFAULT 9000,
  other_deductions_cents INTEGER NOT NULL DEFAULT 0,
  additions_cents INTEGER NOT NULL DEFAULT 0,
  source_reference TEXT NOT NULL DEFAULT '',
  source_driver_code TEXT NOT NULL DEFAULT '',
  source_pdf_r2_key TEXT,
  generated_pdf_r2_key TEXT,
  notes TEXT NOT NULL DEFAULT '',
  commission_bps INTEGER NOT NULL,
  parcel_count INTEGER,
  checked INTEGER NOT NULL DEFAULT 0,
  recorded_at TEXT NOT NULL,
  finalized_at TEXT,
  reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (driver_id, station, week_start)
);
CREATE INDEX IF NOT EXISTS idx_invoice_checks_week ON invoice_checks(week_start, station);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_username TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  station TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
