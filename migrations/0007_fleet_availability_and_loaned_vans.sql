ALTER TABLE fleet ADD COLUMN available INTEGER NOT NULL DEFAULT 1;
ALTER TABLE driver_vehicles ADD COLUMN vehicle_type TEXT NOT NULL DEFAULT 'Mini';
ALTER TABLE routes ADD COLUMN borrowed_van_driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL;
ALTER TABLE route_events ADD COLUMN recipient_borrowed_van_driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL;
ALTER TABLE invoice_checks ADD COLUMN van_rental_credit_cents INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS driver_van_overrides (
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Available', 'Unavailable')),
  updated_at TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (driver_id, day)
);
