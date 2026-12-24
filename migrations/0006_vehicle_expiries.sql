ALTER TABLE fleet ADD COLUMN insurance_expiry TEXT;
ALTER TABLE fleet ADD COLUMN safety_expiry TEXT;
ALTER TABLE driver_vehicles ADD COLUMN insurance_expiry TEXT;
ALTER TABLE driver_vehicles ADD COLUMN safety_expiry TEXT;
