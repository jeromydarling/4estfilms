-- Two small things a promo code needs.
--
-- expires_at    the moment the code stops working (ISO 8601 with offset, like
--               a stop's showtime). NULL = never.
-- pays_partner  1 = seats sold through this code earn its partner the usual
--               dollar a seat on the partner pay list. 0 = a discount code
--               with nobody to pay (cast, friends, a promotion).
ALTER TABLE bo_promo_codes ADD COLUMN expires_at TEXT;
ALTER TABLE bo_promo_codes ADD COLUMN pays_partner INTEGER NOT NULL DEFAULT 1;
