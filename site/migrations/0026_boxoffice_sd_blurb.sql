-- The Sioux Falls nights carried the seed's venue blurb, which mentions the
-- balcony. The balcony is out of service, and the premiere page already tells
-- the State Theatre's story in its own words, so the blurb goes. Only a blurb
-- that still says "balcony" is cleared: one rewritten later in the admin stays.
UPDATE bo_events
   SET blurb = NULL
 WHERE slug IN ('sioux-falls-state', 'sioux-falls-state-2')
   AND blurb LIKE '%balcony%';
