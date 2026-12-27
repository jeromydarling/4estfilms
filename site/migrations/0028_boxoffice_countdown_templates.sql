-- Editable countdown emails.
--
-- bo_templates      the wording of each countdown email, per audience
--                   ('ga', 'vip', 'donor') and per step (14, 7, 3, 1 days
--                   out). No row means the built-in default is used, so the
--                   first countdown works without anyone editing anything.
-- bo_countdown_sent a countdown sent to somebody with no ticket order to hang
--                   it on (a donor, a Sponsor a Family buyer). Ticket holders
--                   are still tracked per order in bo_reminders.
-- bo_mailtoken      one unsubscribe token per address, so the link in a
--                   countdown email works without being a newsletter subscriber.
-- bo_optout         addresses that asked not to get countdown emails.
CREATE TABLE IF NOT EXISTS bo_templates (
  segment TEXT NOT NULL,
  step INTEGER NOT NULL,
  subject TEXT NOT NULL,
  heading TEXT NOT NULL,
  body_html TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (segment, step)
);

CREATE TABLE IF NOT EXISTS bo_countdown_sent (
  event_id INTEGER NOT NULL,
  email TEXT NOT NULL,
  threshold_days INTEGER NOT NULL,
  segment TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (event_id, email, threshold_days)
);

CREATE TABLE IF NOT EXISTS bo_mailtoken (
  email TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS bo_optout (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
