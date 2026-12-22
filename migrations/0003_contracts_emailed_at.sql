-- Track when signed onboarding contracts were last emailed to each driver
ALTER TABLE drivers ADD COLUMN contracts_emailed_at TEXT;
