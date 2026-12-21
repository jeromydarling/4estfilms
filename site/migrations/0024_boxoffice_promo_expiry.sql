-- A promo code can end on its own. NULL = never; otherwise the code stops
-- working at that moment (ISO 8601 with offset, like a stop's showtime).
ALTER TABLE bo_promo_codes ADD COLUMN expires_at TEXT;
