import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { isAdmin } from '../../../../lib/admin';
import { buildCountdown, getTemplate, mailToken, optedOut, unsubscribeUrl, type Segment, type Show } from '../../../../lib/countdown';
import { send } from '../../../../lib/email';

export const prerender = false;

/**
 * The countdown. Everyone connected to a stop hears from us four times as the
 * show approaches: two weeks out, one week, three days, and the day before.
 * Ticket holders get their codes again, because the email is the ticket and
 * inboxes are where tickets go to be lost. Three audiences — general, VIP,
 * donors and sponsors — each with wording that is edited in the admin
 * (Box office → Countdown emails).
 *
 * Fired daily by a GitHub Actions cron with the admin bearer, the same
 * alarm clock the morning digest uses. One row in bo_reminders per order
 * per threshold, so a re-run on the same day sends nothing twice. A buyer
 * who purchases inside a threshold simply starts at the next one.
 *
 * POST { "dry": true } reports what would be sent without sending it.
 */

const THRESHOLDS = [14, 7, 3, 1] as const;

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

interface EventRow {
  id: number;
  slug: string;
  title: string;
  venue: string;
  city: string;
  region: string | null;
  starts_at: string;
  doors_at: string | null;
}

/** Whole days from the venue-local today to the venue-local show date. */
function daysUntil(startsAt: string, nowMs: number): number {
  const m = /([+-]\d{2}):(\d{2})$/.exec(startsAt);
  const offsetMin = m
    ? (m[1].startsWith('-') ? -1 : 1) * (Math.abs(Number(m[1])) * 60 + Number(m[2]))
    : 0;
  const local = new Date(nowMs + offsetMin * 60_000);
  const [sy, sm, sd] = startsAt.slice(0, 10).split('-').map(Number);
  const show = Date.UTC(sy, sm - 1, sd);
  const today = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return Math.round((show - today) / 86_400_000);
}

export const POST: APIRoute = async ({ request, url }) => {
  if (!(await isAdmin(request, url))) return json({ ok: false }, 404);

  let dry = false;
  try {
    const body = (await request.json()) as { dry?: boolean };
    dry = body?.dry === true;
  } catch {
    /* no body is a live run */
  }
  return runReminders(dry);
};

/** The job itself — called by the route above and by the Worker's cron trigger (worker.ts). */
export async function runReminders(dry = false): Promise<Response> {

  const db = env.DB;
  const now = Date.now();

  const ev = await db
    .prepare(
      `SELECT id, slug, title, venue, city, region, starts_at, doors_at
         FROM bo_events WHERE status IN ('on_sale', 'closed') ORDER BY starts_at`
    )
    .all<EventRow>();
  const events = ev.results ?? [];
  const out = await optedOut();

  let sent = 0;
  let failed = 0;
  let wouldSend = 0;
  const detail: { event: string; days: number; sent: Record<Segment, number> }[] = [];

  for (const event of events) {
    const days = daysUntil(event.starts_at, now);
    if (!THRESHOLDS.includes(days as (typeof THRESHOLDS)[number])) continue;
    const step = days as (typeof THRESHOLDS)[number];
    const show: Show = event;
    const counts: Record<Segment, number> = { ga: 0, vip: 0, donor: 0 };
    const templates = {
      ga: await getTemplate('ga', step),
      vip: await getTemplate('vip', step),
      donor: await getTemplate('donor', step),
    };

    const deliver = async (seg: Segment, to: string, name: string | null, codes: string[]) => {
      const token = await mailToken(to);
      const mail = buildCountdown({
        template: templates[seg], show, name, codes, segment: seg, unsubscribeUrl: unsubscribeUrl(token),
      });
      await send({ to, subject: mail.subject, html: mail.html, text: mail.text, token, campaign: `boxoffice-countdown-${seg}` });
    };

    // Ticket holders, one email per paid order, with that order's codes.
    const orders = await db
      .prepare(
        `SELECT o.id, o.buyer_name, o.buyer_email,
                EXISTS (SELECT 1 FROM bo_tickets t WHERE t.order_id = o.id AND t.void_at IS NULL AND t.tier = 'vip') AS has_vip
           FROM bo_orders o
          WHERE o.event_id = ?1 AND o.status = 'paid'
            AND o.buyer_email IS NOT NULL AND o.buyer_email <> ''
            AND NOT EXISTS (
              SELECT 1 FROM bo_reminders r
               WHERE r.event_id = o.event_id AND r.order_id = o.id AND r.threshold_days = ?2
            )
          ORDER BY o.id`
      )
      .bind(event.id, days)
      .all<{ id: number; buyer_name: string | null; buyer_email: string; has_vip: number }>();

    for (const order of orders.results ?? []) {
      if (out.has(order.buyer_email.trim().toLowerCase())) continue;
      const tix = await db
        .prepare(`SELECT code FROM bo_tickets WHERE order_id = ?1 AND void_at IS NULL ORDER BY seq`)
        .bind(order.id)
        .all<{ code: string }>();
      const codes = (tix.results ?? []).map((t) => t.code);
      if (!codes.length) continue;
      const seg: Segment = order.has_vip ? 'vip' : 'ga';
      wouldSend++;
      if (dry) continue;
      try {
        await deliver(seg, order.buyer_email, order.buyer_name, codes);
      } catch (err) {
        failed++;
        console.error('countdown send failed', { order: order.id, err });
        continue; // not recorded, so tomorrow's run does not skip them — and a later step still reaches them
      }
      await db
        .prepare(`INSERT INTO bo_reminders (event_id, order_id, buyer_email, threshold_days) VALUES (?1, ?2, ?3, ?4)`)
        .bind(event.id, order.id, order.buyer_email, days)
        .run();
      sent++;
      counts[seg]++;
    }

    // Donors and sponsors with no ticket here: one email per address.
    const others = await db
      .prepare(
        `WITH people AS (
           SELECT lower(giver_email) AS email, MIN(giver_name) AS name
             FROM bo_offerings
            WHERE event_id = ?1 AND giver_email IS NOT NULL AND giver_email <> '' AND refunded_cents < amount_cents
            GROUP BY lower(giver_email)
           UNION
           SELECT lower(buyer_email), MIN(buyer_name)
             FROM bo_orders
            WHERE sponsor_stop_id = ?1 AND status = 'paid' AND buyer_email IS NOT NULL AND buyer_email <> ''
            GROUP BY lower(buyer_email)
         )
         SELECT email, MIN(name) AS name FROM people
          WHERE email NOT IN (
                  SELECT lower(buyer_email) FROM bo_orders
                   WHERE event_id = ?1 AND status = 'paid' AND buyer_email IS NOT NULL
                     AND EXISTS (SELECT 1 FROM bo_tickets t WHERE t.order_id = bo_orders.id AND t.void_at IS NULL))
            AND email NOT IN (SELECT email FROM bo_countdown_sent WHERE event_id = ?1 AND threshold_days = ?2)
          GROUP BY email ORDER BY email`
      )
      .bind(event.id, days)
      .all<{ email: string; name: string | null }>();

    for (const p of others.results ?? []) {
      if (out.has(p.email)) continue;
      wouldSend++;
      if (dry) continue;
      try {
        await deliver('donor', p.email, p.name, []);
      } catch (err) {
        failed++;
        console.error('countdown send failed', { donor: p.email, err });
        continue;
      }
      await db
        .prepare(`INSERT OR IGNORE INTO bo_countdown_sent (event_id, email, threshold_days, segment) VALUES (?1, ?2, ?3, 'donor')`)
        .bind(event.id, p.email, days)
        .run();
      sent++;
      counts.donor++;
    }
    detail.push({ event: event.slug, days, sent: dry ? { ga: 0, vip: 0, donor: 0 } : counts });
  }

  return json({ ok: true, dry, events_checked: events.length, would_send: wouldSend, sent, failed, detail });
}
