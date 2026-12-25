-- Sioux Falls rejigger: the holdback shrinks and the VIP block with it.
-- About 32 seats a night is what cast, cast family and sponsors actually
-- need, so holds go 55 -> 32 and the public pool grows from 100 to 123
-- (155 seats, 32 held). VIP is 45 of that pool, after the holds; general
-- admission gets the rest, 78 at full availability.
--
-- Data only, and safe to run twice. Each update moves only the number the
-- earlier migration set (holds 55 from 0023, vip_cap 55 from 0028), so a
-- number the admin has changed since stays as it is. Seats already sold
-- are not touched: existing orders count against the new pool and cap.
UPDATE bo_events SET holds = 32
  WHERE slug IN ('sioux-falls-state', 'sioux-falls-state-2') AND holds = 55;

UPDATE bo_events SET vip_cap = 45
  WHERE slug IN ('sioux-falls-state', 'sioux-falls-state-2') AND vip_cap = 55;
