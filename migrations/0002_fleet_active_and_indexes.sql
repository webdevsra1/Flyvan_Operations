-- Add Active/Inactive flag to fleet and cross-station lookup indexes
ALTER TABLE fleet ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_routes_day_driver ON routes(day, driver_id);
CREATE INDEX IF NOT EXISTS idx_availability_day_driver ON availability(day, driver_id);
