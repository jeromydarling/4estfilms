-- Sioux Falls VIP keeps outselling general admission: the VIP block goes from
-- 35 seats a night to 55. The public pool is still 100 a night (155 seats, 55
-- held), so general admission is 100 minus VIP sold minus GA sold.
--
-- Data only, and safe to run twice. It moves only a cap that is still the
-- 35 set in 0027, so a number the admin has changed since stays as it is.
-- Seats already sold are not touched: the check is sold-so-far against the
-- new cap, so every existing VIP order counts toward the 55.
UPDATE bo_events SET vip_cap = 55
  WHERE slug IN ('sioux-falls-state', 'sioux-falls-state-2') AND vip_cap = 35;
