import { env } from 'cloudflare:workers';
import {
  GROUP_CONTACT,
  SPONSOR,
  newTicketCode,
  parseConsumes,
  seatPool,
  vipOpen,
  priceBasket,
  sponsorTier,
  type BasketLine,
  type EventRow,
  type PricedLine,
  type Product,
  type SponsorTier,
} from './boxoffice';

/**
 * Everything that touches the box office tables.
 *
 * One module, because the webhook, the door and the admin all have to agree
 * about what a sale does — and three copies of "mint the tickets and draw
 * down the shirts" is three chances to disagree.
 */

const db = () => env.DB;

export async function getEvent(slug: string): Promise<EventRow | null> {
  return (
    (await db()
      .prepare(`SELECT * FROM bo_events WHERE slug = ?1`)
      .bind(slug)
      .first<EventRow>()) ?? null
  );
}

export async function getEventById(id: number): Promise<EventRow | null> {
  return (await db().prepare(`SELECT * FROM bo_events WHERE id = ?1`).bind(id).first<EventRow>()) ?? null;
}

export async function listEvents(statuses?: string[]): Promise<EventRow[]> {
  const sql = statuses?.length
    ? `SELECT * FROM bo_events WHERE status IN (${statuses.map((_, i) => `?${i + 1}`).join(',')}) ORDER BY starts_at`
    : `SELECT * FROM bo_events ORDER BY starts_at`;
  const r = await db().prepare(sql).bind(...(statuses ?? [])).all<EventRow>();
  return r.results ?? [];
}

export async function getProducts(): Promise<Map<string, Product>> {
  const r = await db().prepare(`SELECT * FROM bo_products WHERE active = 1 ORDER BY sort`).all<Product>();
  return new Map((r.results ?? []).map((p) => [p.sku, p]));
}

/** SKU → price override (null means use the catalogue price). */
export async function getOffered(eventId: number): Promise<Map<string, number | null>> {
  const r = await db()
    .prepare(`SELECT sku, price_cents FROM bo_event_products WHERE event_id = ?1`)
    .bind(eventId)
    .all<{ sku: string; price_cents: number | null }>();
  return new Map((r.results ?? []).map((x) => [x.sku, x.price_cents]));
}

/** SKUs that are stocked per size, read from inventory rather than hard-coded. */
export async function sizedSkus(): Promise<Set<string>> {
  const r = await db()
    .prepare(`SELECT DISTINCT sku FROM bo_inventory WHERE size <> ''`)
    .all<{ sku: string }>();
  return new Set((r.results ?? []).map((x) => x.sku));
}

/**
 * Seats sold, counted from the tickets themselves.
 *
 * Not from a column on the event that something has to remember to update,
 * and not from order line items — tickets are what the door scans, so they
 * are what capacity has to mean.
 */
export async function soldAdmits(eventId: number): Promise<number> {
  // Plus the seats an unpaid group invoice is holding: a parish that has
  // been promised forty seats on a cheque must not find them sold under it.
  const r = await db()
    .prepare(
      `SELECT (SELECT COUNT(*) FROM bo_tickets WHERE event_id = ?1 AND void_at IS NULL)
            + (SELECT COALESCE(SUM(reserved_admits), 0) FROM bo_orders
                WHERE event_id = ?1 AND status = 'unpaid') AS n`
    )
    .bind(eventId)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/** Sponsored seats bought for a stop, from paid orders only: a refund frees them. */
export async function sponsoredSeats(eventId: number): Promise<number> {
  const r = await db()
    .prepare(
      `SELECT COALESCE(SUM(sponsor_seats), 0) AS n FROM bo_orders
        WHERE sponsor_stop_id = ?1 AND status = 'paid'`
    )
    .bind(eventId)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/**
 * Sponsored seats that are still spoken for at the door: paid for, not yet
 * released to the general audience at showtime. Families sit in them without
 * a ticket, so the door must not sell them a second time.
 */
export async function sponsoredHeld(event: EventRow): Promise<number> {
  return Math.max(0, (await sponsoredSeats(event.id)) - (event.sponsor_released ?? 0));
}

/** VIP seats taken, sold or comped, from live tickets: a refund hands the seat back. */
export async function vipSold(eventId: number): Promise<number> {
  const r = await db()
    .prepare(`SELECT COUNT(*) AS n FROM bo_tickets WHERE event_id = ?1 AND tier = 'vip' AND void_at IS NULL`)
    .bind(eventId)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/**
 * The web's seats for a stop, in one place so every page and the checkout
 * read the same arithmetic: sold tickets, sponsored seats and VIP all come
 * out of the one pool.
 */
export async function poolFor(event: EventRow) {
  const [sold, sponsored, vip] = await Promise.all([
    soldAdmits(event.id),
    sponsoredSeats(event.id),
    vipSold(event.id),
  ]);
  return { sold, sponsored, vipSold: vip, ...seatPool(event, sold, sponsored, vip) };
}

/** What the browser says about sponsoring: a tier, how many, and which stop. */
export interface SponsorPick {
  tier?: string | null;
  qty?: number | null;
  stop?: string | null;
}

export interface SponsorQuote {
  tier: SponsorTier;
  qty: number;
  seats: number;
  cents: number;
  stop: EventRow;
  /** Sponsored seats still open at that stop after this one. */
  left: number;
}

/**
 * Price a sponsorship and check it against the stop's pool.
 *
 * Bound to the stop being bought unless the buyer chose another upcoming
 * one. The Whole Block needs a confirmed partner at *that* stop, and nothing
 * may take a stop past the cap — a house cannot place sponsored seats it
 * does not have.
 */
export async function sponsorQuote(
  pick: SponsorPick | null | undefined,
  here: EventRow,
  /** General seats the same basket takes at `here`, so the two cannot both claim the last seat. */
  generalTaken = 0
): Promise<{ ok: true; sponsor: SponsorQuote | null } | { ok: false; error: string }> {
  if (!pick || !pick.tier || pick.tier === 'none') return { ok: true, sponsor: null };

  const tier = sponsorTier(pick.tier);
  if (!tier) return { ok: false, error: 'That sponsorship isn’t offered.' };

  const qty = Math.floor(Number(pick.qty ?? 1));
  if (!Number.isFinite(qty) || qty < 1 || qty > SPONSOR.maxQty) {
    return { ok: false, error: 'Choose how many families to sponsor.' };
  }

  const stop = pick.stop && pick.stop !== here.slug ? await getEvent(String(pick.stop)) : here;
  if (!stop || stop.status !== 'on_sale') return { ok: false, error: 'That stop isn’t taking sponsorships.' };
  if (tier.partnerOnly && !stop.partner_confirmed) {
    return { ok: false, error: `${tier.name} needs a confirmed local partner at ${stop.venue}.` };
  }

  const seats = tier.seats * qty;
  // Sponsored seats are general seating in the same house, so they come out
  // of the same pool at payment. Where the house size isn't confirmed
  // (capacity 0) there is no pool to measure against, only the stop's cap.
  let open = SPONSOR.capPerStop - (await sponsoredSeats(stop.id));
  if (stop.capacity > 0) {
    const pool = await poolFor(stop);
    open = Math.min(open, pool.gaLeft - (stop.id === here.id ? generalTaken : 0));
  }
  if (seats > open) {
    return {
      ok: false,
      error:
        open <= 0
          ? `Every sponsored seat at ${stop.venue} is covered — thank you. Try another stop.`
          : `Only ${open} sponsored ${open === 1 ? 'seat is' : 'seats are'} left at ${stop.venue}.`,
    };
  }

  return { ok: true, sponsor: { tier, qty, seats, cents: tier.cents * qty, stop, left: open - seats } };
}

/**
 * Mint tickets for an order that exists without any — a group invoice that
 * has just been paid. Same shape as the tickets recordOrder writes, so the
 * door cannot tell the difference.
 */
export async function mintTickets(orderId: number, event: EventRow, admits: number, label: string | null): Promise<string[]> {
  const d = db();
  const codes = Array.from({ length: admits }, () => newTicketCode());
  const stmts = codes.map((code, i) =>
    d
      .prepare(`INSERT INTO bo_tickets (code, order_id, event_id, label, seq) VALUES (?1, ?2, ?3, ?4, ?5)`)
      .bind(code, orderId, event.id, label, i + 1)
  );
  if (stmts.length) await d.batch(stmts);
  return codes;
}

export interface PromoRow {
  id: number;
  code: string;
  partner: string;
  event_id: number | null;
  kind: string;
  value: number;
  max_uses: number | null;
  uses: number;
  active: number;
  /** The moment the code stops working. Null = never. */
  expires_at?: string | null;
}

/** Looks up a code and says plainly why it will not work, if it will not. */
export async function checkPromo(
  code: string,
  eventId: number
): Promise<{ promo: PromoRow | null; error?: string }> {
  const c = code.trim().toUpperCase();
  if (!c) return { promo: null };
  if (!/^[A-Z0-9][A-Z0-9-]{1,30}$/.test(c)) return { promo: null, error: 'That code isn’t valid.' };

  const row = await db()
    .prepare(`SELECT * FROM bo_promo_codes WHERE code = ?1`)
    .bind(c)
    .first<PromoRow>();

  if (!row || !row.active) return { promo: null, error: 'That code isn’t valid.' };
  if (row.expires_at && Date.now() >= Date.parse(row.expires_at)) {
    return { promo: null, error: 'That code has expired.' };
  }
  if (row.event_id !== null && row.event_id !== eventId) {
    return { promo: null, error: 'That code is for a different stop.' };
  }
  if (row.max_uses !== null && row.uses >= row.max_uses) {
    return { promo: null, error: 'That code has been used up.' };
  }
  return { promo: row };
}

export interface RecordOrderInput {
  event: EventRow;
  lines: PricedLine[];
  subtotal_cents: number;
  discount_cents: number;
  total_cents: number;
  fee_cents: number;
  promo_code: string | null;
  channel: 'web' | 'door_card' | 'door_cash' | 'comp';
  buyer_name?: string | null;
  buyer_email?: string | null;
  buyer_phone?: string | null;
  operator?: string | null;
  /** Sales tax Stripe collected on top of the total. Zero for cash and comps. */
  tax_cents?: number;
  /** Why a comp was issued, or anything else worth remembering. */
  note?: string | null;
  /** Sponsor a Family, bound to a stop. Already priced and checked. */
  sponsor?: { tier: SponsorTier; qty: number; seats: number; stop_id: number } | null;
  stripe_session_id?: string | null;
  stripe_payment_intent?: string | null;
  /** A door device's id for a sale it made offline. Makes replay safe. */
  offline_id?: string | null;
  /** Codes minted by the door while offline, so its printed stubs still scan. */
  ticket_codes?: string[];
}

export interface RecordedOrder {
  orderId: number;
  codes: string[];
  duplicate: boolean;
}

/**
 * Write a sale: the order, its lines, one ticket per admission, and the stock
 * it draws down — in a single D1 batch, which runs as one transaction.
 *
 * Idempotent on whichever key the channel has. Stripe retries webhooks, and a
 * door on a bad connection will replay its queue; neither may sell a seat
 * twice. The order id is resolved by sub-select on that unique key rather
 * than last_insert_rowid(), which stops being the order's id the moment the
 * first line item is inserted.
 */
export async function recordOrder(input: RecordOrderInput): Promise<RecordedOrder> {
  const d = db();
  const key = input.stripe_session_id
    ? { col: 'stripe_session_id', val: input.stripe_session_id }
    : { col: 'offline_id', val: input.offline_id! };

  if (!key.val) throw new Error('recordOrder needs a stripe_session_id or an offline_id');

  const existing = await d
    .prepare(`SELECT id FROM bo_orders WHERE ${key.col} = ?1`)
    .bind(key.val)
    .first<{ id: number }>();

  if (existing) {
    const t = await d
      .prepare(`SELECT code FROM bo_tickets WHERE order_id = ?1 ORDER BY seq`)
      .bind(existing.id)
      .all<{ code: string }>();
    return { orderId: existing.id, codes: (t.results ?? []).map((x) => x.code), duplicate: true };
  }

  const admits = input.lines.reduce((n, l) => n + l.admits * l.qty, 0);
  const supplied = input.ticket_codes ?? [];
  const codes = Array.from({ length: admits }, (_, i) => supplied[i] ?? newTicketCode());
  // One tier per ticket, in the order the lines were written, so the door can
  // tell the usher who goes in early.
  const tiers = input.lines.flatMap((l) => Array<string>(l.admits * l.qty).fill(l.sku === 'vip' ? 'vip' : 'ga'));

  const sized = await sizedSkus();
  const products = await getProducts();

  const orderIdSql = `(SELECT id FROM bo_orders WHERE ${key.col} = ?1)`;
  const stmts: D1PreparedStatement[] = [];

  stmts.push(
    d
      .prepare(
        `INSERT INTO bo_orders
           (event_id, stripe_session_id, stripe_payment_intent, offline_id,
            buyer_name, buyer_email, buyer_phone, subtotal_cents, discount_cents,
            total_cents, fee_cents, promo_code, channel, operator, tax_cents, note,
            sponsor_tier, sponsor_qty, sponsor_seats, sponsor_stop_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)`
      )
      .bind(
        input.event.id,
        input.stripe_session_id ?? null,
        input.stripe_payment_intent ?? null,
        input.offline_id ?? null,
        input.buyer_name ?? null,
        (input.buyer_email ?? '').toLowerCase() || null,
        input.buyer_phone ?? null,
        input.subtotal_cents,
        input.discount_cents,
        input.total_cents,
        input.fee_cents,
        input.promo_code,
        input.channel,
        input.operator ?? null,
        input.tax_cents ?? 0,
        input.note ?? null,
        input.sponsor?.tier.id ?? null,
        input.sponsor?.qty ?? 0,
        input.sponsor?.seats ?? 0,
        input.sponsor?.stop_id ?? null
      )
  );

  // The sponsorship is a line on the order like anything else bought, so the
  // report's "sold by type" and the CSVs see it without special pleading.
  if (input.sponsor) {
    stmts.push(
      d
        .prepare(
          `INSERT INTO bo_order_items (order_id, sku, name, qty, unit_price_cents, size, admits)
           VALUES (${orderIdSql}, 'sponsor', ?2, ?3, ?4, NULL, 0)`
        )
        .bind(key.val, `Sponsor a Family — ${input.sponsor.tier.name}`, input.sponsor.qty, input.sponsor.tier.cents)
    );
  }

  for (const l of input.lines) {
    stmts.push(
      d
        .prepare(
          `INSERT INTO bo_order_items (order_id, sku, name, qty, unit_price_cents, size, admits)
           VALUES (${orderIdSql}, ?2, ?3, ?4, ?5, ?6, ?7)`
        )
        .bind(key.val, l.sku, l.name, l.qty, l.unit_price_cents, l.size ?? null, l.admits)
    );

    // Stock. A package draws down the same shirts a standalone shirt does,
    // so this walks `consumes` rather than the SKU that was bought.
    const p = products.get(l.sku);
    if (p) {
      for (const [csku, per] of Object.entries(parseConsumes(p))) {
        const size = sized.has(csku) ? (l.size ?? '') : '';
        stmts.push(
          d
            .prepare(
              `UPDATE bo_inventory SET on_hand = on_hand - ?1 WHERE sku = ?2 AND size = ?3`
            )
            .bind(per * l.qty, csku, size)
        );
      }
    }
  }

  codes.forEach((code, i) => {
    stmts.push(
      d
        .prepare(
          `INSERT INTO bo_tickets (code, order_id, event_id, label, seq, tier)
           VALUES (?2, ${orderIdSql}, ?3, ?4, ?5, ?6)`
        )
        .bind(key.val, code, input.event.id,
          // A VIP ticket says so on the door's list, so the usher sees it.
          tiers[i] === 'vip' ? `VIP — ${input.buyer_name ?? 'guest'}` : (input.buyer_name ?? null),
          i + 1, tiers[i] ?? 'ga')
    );
  });

  if (input.promo_code) {
    stmts.push(
      d.prepare(`UPDATE bo_promo_codes SET uses = uses + 1 WHERE code = ?1`).bind(input.promo_code)
    );
  }

  await d.batch(stmts);

  const row = await d
    .prepare(`SELECT id FROM bo_orders WHERE ${key.col} = ?1`)
    .bind(key.val)
    .first<{ id: number }>();

  return { orderId: row?.id ?? 0, codes, duplicate: false };
}

/**
 * Price a basket against a stop, checking the code and the house.
 *
 * Shared by the public checkout and the door so that a seat sold at the
 * window and a seat sold on a phone are counted by the same arithmetic.
 */
export type Quote =
  | { ok: false; error: string; soldOut?: boolean; left?: number; gaLeft?: number; vipLeft?: number }
  | {
      ok: true;
      priced: ReturnType<typeof priceBasket>;
      promo: PromoRow | null;
      sold: number;
      left: number;
      /** General and VIP seats still available, for the page to say which is gone. */
      gaLeft: number;
      vipLeft: number;
      /** Sponsor a Family, if chosen. Outside the promo: codes discount seats, not sponsorships. */
      sponsor: SponsorQuote | null;
      /** Tickets after the code, plus the sponsorship. What the card is charged. */
      grand_total_cents: number;
    };

export async function quote(
  event: EventRow,
  basket: BasketLine[],
  promoCode?: string | null,
  opts: { door?: boolean; sponsor?: SponsorPick | null } = {}
): Promise<Quote> {
  const [products, offered] = await Promise.all([getProducts(), getOffered(event.id)]);
  const { promo, error: promoError } = promoCode
    ? await checkPromo(promoCode, event.id)
    : { promo: null, error: undefined };

  if (promoCode && promoError) return { ok: false, error: promoError };

  const priced = priceBasket(basket, products, offered, promo);
  if (priced.error) return { ok: false, error: priced.error };

  // Holds come off what the web may sell. The door is the house's own hand
  // and sells into them — that is what they are held for.
  //
  // On the web every kind of seat draws from the one pool: general, VIP and
  // sponsored. VIP also has its own block, kept back until the release date.
  const vipQty = priced.lines.filter((l) => l.sku === 'vip').reduce((n, l) => n + l.qty * l.admits, 0);
  const generalQty = priced.admits - vipQty;
  let sold: number;
  let left: number;
  let gaLeft: number;
  let vipLeft: number;
  if (opts.door) {
    sold = await soldAdmits(event.id);
    left = event.capacity - sold - (await sponsoredHeld(event));
    gaLeft = left;
    vipLeft = 0;
  } else {
    const pool = await poolFor(event);
    ({ sold, left, gaLeft, vipLeft } = pool);
  }

  // VIP is sold on the web and by the comp form, where its block and release
  // date are enforced. The door sells general seats into the holds.
  if (vipQty > 0 && opts.door) {
    return { ok: false, error: 'VIP is sold online, not at the door.', left };
  }
  if (vipQty > 0 && !vipOpen(event)) {
    return { ok: false, error: 'VIP seats are no longer on sale.', left };
  }
  if (priced.admits > left) {
    return {
      ok: false,
      error:
        left <= 0
          ? 'This stop is sold out.'
          : `Only ${left} ${left === 1 ? 'seat is' : 'seats are'} left.`,
      soldOut: left <= 0,
      left,
    };
  }
  if (vipQty > vipLeft) {
    return {
      ok: false,
      error:
        vipLeft <= 0
          ? 'VIP is sold out.'
          : `Only ${vipLeft} VIP ${vipLeft === 1 ? 'seat is' : 'seats are'} left.`,
      left,
      gaLeft,
      vipLeft,
    };
  }
  if (generalQty > gaLeft) {
    return {
      ok: false,
      error:
        gaLeft <= 0
          ? 'General admission is sold out.'
          : `Only ${gaLeft} general ${gaLeft === 1 ? 'seat is' : 'seats are'} left.`,
      left,
      gaLeft,
      vipLeft,
    };
  }

  const sp = await sponsorQuote(opts.sponsor, event, generalQty);
  if (!sp.ok) return { ok: false, error: sp.error };

  // Stripe will not open a payment for nothing, or for under fifty cents. A
  // code that covers the whole basket would otherwise reach the button and
  // fail there, with no explanation. The door takes its own cash and is exempt.
  const due = priced.total_cents + (sp.sponsor?.cents ?? 0);
  if (!opts.door && due < 50) {
    return {
      ok: false,
      error: due <= 0
        ? `That code covers the whole order, so there is nothing to pay online. Write to ${GROUP_CONTACT} and we’ll issue your tickets.`
        : 'The total is under 50¢, which the card processor can’t take. Add a ticket or remove the code.',
    };
  }

  return {
    ok: true,
    priced,
    promo,
    sold,
    left,
    gaLeft,
    vipLeft,
    sponsor: sp.sponsor,
    grand_total_cents: priced.total_cents + (sp.sponsor?.cents ?? 0),
  };
}
