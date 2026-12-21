-- CAST10: 10% off tickets, any stop, for the cast and their people until the
-- public launch on Christmas Day. It ends at midnight (Central) as Christmas
-- Day begins, so the last day it works is the 24th.
--
-- Nobody is owed anything for CAST10: it is kept off the partner pay list.
--
-- Safe to run twice: an existing CAST10 is left exactly as it is, so a change
-- made later in the admin is never put back.
INSERT OR IGNORE INTO bo_promo_codes (code, partner, event_id, kind, value, max_uses, active, expires_at, pays_partner)
VALUES ('CAST10', 'Cast and friends', NULL, 'percent', 10, NULL, 1, '2026-12-25T00:00:00-06:00', 0);
