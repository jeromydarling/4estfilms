import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { isAdmin } from '../../../../lib/admin';
import { stopTotals } from '../../../../lib/boxoffice-report';
import { money, showTime } from '../../../../lib/boxoffice';
import { layout, send, SITE } from '../../../../lib/email';
import { teamRecipients } from '../../../../lib/boxoffice-webhook';

export const prerender = false;

/**
 * The evening email: what sold today — tickets and gifts together — and the
 * running totals. Fired by a GitHub Actions cron with the admin bearer token,
 * like the morning digest, and sent to the same people who get a note for
 * every sale (teamRecipients).
 *
 * "Today" is the Central-time day, because that is the day the people reading
 * it have lived; created_at is stored in UTC.
 */
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** [start, end) of the America/Chicago day containing `now`, as SQLite UTC timestamps. */
export function chicagoDay(now = new Date()): { label: string; from: string; to: string } {
  const parts = (d: Date) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago', hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      }).formatToParts(d).map((x) => [x.type, x.value])
    );
    return { y: +p.year, m: +p.month, d: +p.day, asUtc: Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) };
  };
  // Chicago wall clock minus UTC, at a given instant.
  const offsetAt = (ms: number) => parts(new Date(ms)).asUtc - Math.floor(ms / 1000) * 1000;
  // Midnight Chicago of a calendar date, as a UTC instant. The offset is read
  // at the midnight itself (a second pass), because on the day the clocks
  // change the offset at noon is not the offset at midnight.
  const midnight = (y: number, m: number, d: number) => {
    const wall = Date.UTC(y, m - 1, d);
    let t = wall - offsetAt(wall);
    t = wall - offsetAt(t);
    return t;
  };
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const c = parts(now);
  const start = midnight(c.y, c.m, c.d);
  const nd = new Date(Date.UTC(c.y, c.m - 1, c.d + 1));
  const end = midnight(nd.getUTCFullYear(), nd.getUTCMonth() + 1, nd.getUTCDate());
  return {
    label: `${c.y}-${String(c.m).padStart(2, '0')}-${String(c.d).padStart(2, '0')}`,
    from: fmt(start),
    to: fmt(end),
  };
}

export const POST: APIRoute = async ({ request, url }) => {
  if (!(await isAdmin(request, url))) return json({ ok: false }, 404);
  return runNightly();
};

/**
 * The job itself, with no request in it: the route above calls it after
 * checking the admin password, and the Worker's own cron trigger (worker.ts)
 * calls it directly, so the schedule needs no password at all.
 */
export async function runNightly(): Promise<Response> {

  const db = env.DB;
  const day = chicagoDay();
  const today = day.label;
  const horizon = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);

  const [sales, comps, gifts, giftTotal, salesTotal, stops] = await Promise.all([
    db
      .prepare(
        `SELECT e.venue, e.city, COUNT(*) AS orders, SUM(o.total_cents) AS gross,
                (SELECT COUNT(*) FROM bo_tickets t WHERE t.order_id IN
                   (SELECT id FROM bo_orders WHERE event_id = e.id AND status = 'paid' AND channel != 'comp'
                       AND created_at >= ?1 AND created_at < ?2)) AS seats
           FROM bo_orders o JOIN bo_events e ON e.id = o.event_id
          WHERE o.created_at >= ?1 AND o.created_at < ?2 AND o.status = 'paid' AND o.channel != 'comp'
          GROUP BY e.id ORDER BY gross DESC`
      )
      .bind(day.from, day.to)
      .all<{ venue: string; city: string; orders: number; gross: number; seats: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n FROM bo_orders WHERE channel = 'comp' AND status = 'paid' AND created_at >= ?1 AND created_at < ?2`)
      .bind(day.from, day.to)
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT e.venue, e.city, COUNT(*) AS n, SUM(g.amount_cents) AS cents
           FROM bo_offerings g LEFT JOIN bo_events e ON e.id = g.event_id
          WHERE g.created_at >= ?1 AND g.created_at < ?2
          GROUP BY e.id ORDER BY cents DESC`
      )
      .bind(day.from, day.to)
      .all<{ venue: string | null; city: string | null; n: number; cents: number }>(),
    db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS cents FROM bo_offerings`).first<{ n: number; cents: number }>(),
    db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS cents FROM bo_orders WHERE status = 'paid' AND channel != 'comp'`)
      .first<{ n: number; cents: number }>(),
    stopTotals(),
  ]);

  const li = (items: string[]) =>
    items.length ? `<ul style="margin:0 0 18px;padding-left:18px;">${items.map((i) => `<li>${i}</li>`).join('')}</ul>` : '';
  const h = (t: string) => `<p style="margin:0 0 6px;font-weight:600;color:#f2ede3;">${t}</p>`;

  const saleRows = sales.results ?? [];
  const giftRows = gifts.results ?? [];
  const tGross = saleRows.reduce((n, r) => n + Number(r.gross), 0);
  const tSeats = saleRows.reduce((n, r) => n + Number(r.seats), 0);
  const tOrders = saleRows.reduce((n, r) => n + Number(r.orders), 0);
  const gGifts = giftRows.reduce((n, r) => n + Number(r.n), 0);
  const gCents = giftRows.reduce((n, r) => n + Number(r.cents), 0);

  const soon = stops.filter(
    (s) => s.starts_at.slice(0, 10) >= today && s.starts_at.slice(0, 10) <= horizon && s.capacity > 0
  );
  const allSales = Number(salesTotal?.cents ?? 0);
  const allGifts = Number(giftTotal?.cents ?? 0);

  const body =
    h(`Tickets today — ${money(tGross)}, ${tSeats} ${tSeats === 1 ? 'seat' : 'seats'} in ${tOrders} ${tOrders === 1 ? 'order' : 'orders'}`) +
    (saleRows.length
      ? li(saleRows.map((r) => `${esc(r.venue)}, ${esc(r.city)}: ${r.seats} seats · ${money(Number(r.gross))}`))
      : '<p style="margin:0 0 18px;color:#8b857a;">No ticket sales today.</p>') +
    h(`Gifts today — ${money(gCents)} from ${gGifts} ${gGifts === 1 ? 'gift' : 'gifts'}`) +
    (giftRows.length
      ? li(giftRows.map((r) => `${r.venue ? `${esc(r.venue)}, ${esc(r.city ?? '')}` : 'The tour (no stop)'}: ${r.n} · ${money(Number(r.cents))}`))
      : '<p style="margin:0 0 18px;color:#8b857a;">No gifts today.</p>') +
    (comps && comps.n ? `<p style="margin:0 0 18px;color:#8b857a;">${comps.n} complimentary ${comps.n === 1 ? 'order' : 'orders'} issued today (not counted above).</p>` : '') +
    h(`To date — ${money(allSales + allGifts)}`) +
    li([
      `Tickets: ${money(allSales)} in ${salesTotal?.n ?? 0} orders`,
      `Gifts: ${money(allGifts)} from ${giftTotal?.n ?? 0} gifts`,
    ]) +
    (soon.length
      ? h(`Next 14 days`) +
        li(
          soon.map((s) => {
            const pct = Math.round((s.attendees / s.capacity) * 100);
            return `${esc(s.venue)}, ${esc(s.city)} · ${showTime(s.starts_at)}: ${s.attendees}/${s.capacity} (${pct}%)`;
          })
        )
      : '');

  const to = teamRecipients();
  const subject = `Tonight — ${today}: ${money(tGross)} in tickets, ${money(gCents)} in gifts`;
  const text =
    `Tickets today: ${money(tGross)}, ${tSeats} seats, ${tOrders} orders\n` +
    saleRows.map((r) => `- ${r.venue}, ${r.city}: ${r.seats} seats, ${money(Number(r.gross))}`).join('\n') +
    `\n\nGifts today: ${money(gCents)} from ${gGifts}\n` +
    giftRows.map((r) => `- ${r.venue ?? 'The tour'}: ${r.n}, ${money(Number(r.cents))}`).join('\n') +
    `\n\nTo date: ${money(allSales + allGifts)} (tickets ${money(allSales)}, gifts ${money(allGifts)})`;

  const failed: string[] = [];
  for (const addr of to) {
    try {
      await send({
        to: addr,
        subject,
        html: layout({
          preheader: `${money(tGross + gCents)} today — ${tSeats} seats, ${gGifts} gifts.`,
          heading: 'Tonight at the box office',
          body,
          cta: { href: `${SITE}/admin/boxoffice/`, label: 'Open the box office' },
          footer: '4est Films · sent by the nightly summary',
        }),
        text,
        campaign: 'boxoffice-nightly',
      });
    } catch (err) {
      console.error('nightly send failed', { addr, err });
      failed.push(addr);
    }
  }
  if (failed.length === to.length) return json({ ok: false, error: 'send failed' }, 502);

  return json({
    ok: true, to: to.length, failed: failed.length, day: today,
    ticket_cents: tGross, seats: tSeats, gift_cents: gCents, gifts: gGifts,
  });
}
