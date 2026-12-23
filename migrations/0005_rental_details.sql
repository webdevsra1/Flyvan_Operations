-- Track rental period, total rented days, and total rental cost on Rental fleet vans
ALTER TABLE fleet ADD COLUMN rental_start_date TEXT;
ALTER TABLE fleet ADD COLUMN rental_end_date TEXT;
ALTER TABLE fleet ADD COLUMN rental_days INTEGER;
ALTER TABLE fleet ADD COLUMN rental_cost_cents INTEGER;
