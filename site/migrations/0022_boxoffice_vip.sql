-- VIP tickets, and one pool of seats that every kind of seat draws from.
--
-- vip_cap         seats the stop may give to VIP, sold or comped. 0 = no VIP.
-- vip_release_at  after this moment unclaimed VIP seats go back to general
--                 admission and VIP stops selling. NULL = never.
-- bo_tickets.tier 'ga' or 'vip'. Counted from tickets, like capacity, so a
--                 refund (which voids the ticket) hands the seat back.
--
-- VIP is a limit INSIDE the web pool (capacity - holds), not on top of it:
-- a VIP sale, a VIP comp, a general ticket and a Sponsor a Family seat each
-- take one seat out of the same pool.

ALTER TABLE bo_events ADD COLUMN vip_cap INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bo_events ADD COLUMN vip_release_at TEXT;
ALTER TABLE bo_tickets ADD COLUMN tier TEXT NOT NULL DEFAULT 'ga';
