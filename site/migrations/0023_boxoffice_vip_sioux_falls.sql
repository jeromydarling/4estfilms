-- Sioux Falls premiere: VIP on sale at $35, the web sells 100 a night.
--
-- Data only, and safe to run twice: each statement does nothing once its
-- target has been set, so re-running this after the admin has changed a
-- number cannot put it back.
--
-- 155-seat house, 55 held off the web, so the web sells 100. Of those 100,
-- 24 are the VIP block (the center seats around row D) until the 18th; after
-- that any VIP seat unclaimed goes back to general admission.

INSERT OR IGNORE INTO bo_products (sku, name, kind, price_cents, admits, needs_size, consumes, blurb, sort) VALUES
  ('vip', 'VIP ticket', 'ticket', 3500, 1, 0, NULL,
   'The best seats in the house, the red carpet, and the afterparty.', 12);

UPDATE bo_events SET holds = 55
  WHERE slug IN ('sioux-falls-state', 'sioux-falls-state-2') AND holds = 0;
UPDATE bo_events SET vip_cap = 24
  WHERE slug IN ('sioux-falls-state', 'sioux-falls-state-2') AND vip_cap = 0;
UPDATE bo_events SET vip_release_at = '2027-01-18T00:00:00-06:00'
  WHERE slug IN ('sioux-falls-state', 'sioux-falls-state-2') AND vip_release_at IS NULL;

INSERT OR IGNORE INTO bo_event_products (event_id, sku, price_cents)
  SELECT id, 'vip', NULL FROM bo_events WHERE slug IN ('sioux-falls-state', 'sioux-falls-state-2');
