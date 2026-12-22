import { env } from 'cloudflare:workers';

/**
 * The box office: shared types, money, and the maths behind the reports.
 *
 * Every amount in this system is an INTEGER number of cents. There is no
 * float anywhere in the path from a card to a tithe cheque, because the
 * cumulative error over forty-eight stops is somebody's rent.
 */

export const TOUR = {
  film: 'His Name is Michael',
  year: 2027,
  /** The film's running time. One place, so no page can drift from it. */
  runtime: '84 minutes',
  /** Of the net, after Stripe and the house. The number the parish is told. */
  tithePercent: 10,
  /** Shirt sizes we carry, in the order a human reads them. */
  sizes: ['S', 'M', 'L', 'XL', '2XL'] as const,
  /** Door staff pick their name from this so reports attribute correctly. */
  operators: ['Jeromy', 'Joseph', 'Keely', 'Volunteer'] as const,
} as const;

/**
 * The free-will offering, taken by card through a QR on a sign by the door.
 *
 * The cash in the basket is still counted by hand and typed into the report;
 * this is the other half. Every gift comes with the making-of and the songs,
 * which live in R2 under a prefix the public media route refuses to serve.
 */
export const OFFERING = {
  /** A dollar. Below that the card fee is most of the gift. */
  minCents: 100,
  /** Stripe's own ceiling is higher; this is where a typo stops being a gift. */
  maxCents: 2_500_000,
  presets: [1000, 2500, 5000, 10000] as const,
  giftPrefix: 'private/gift/',
} as const;

/**
 * The most of any one item in a single order. Seats are limited by what is
 * left, long before this; it exists so a typo cannot ask Stripe for a
 * million of something. Past it the buyer is told, plainly, to write to us.
 */
export const ORDER_MAX = 200;
/** Where big groups are sent, in the words the page shows. */
export const GROUP_CONTACT = 'hello@4estfilms.studio';

export type ProductKind = 'ticket' | 'package' | 'merch';

export interface Product {
  sku: string;
  name: string;
  kind: ProductKind;
  price_cents: number;
  admits: number;
  needs_size: number;
  consumes: string | null;
  blurb: string | null;
  sort: number;
}

export interface EventRow {
  id: number;
  slug: string;
  title: string;
  venue: string;
  city: string;
  region: string | null;
  starts_at: string;
  doors_at: string | null;
  capacity: number;
  blurb: string | null;
  poster: string | null;
  /** Street address, box office phone and the venue's own site, for the
   *  public page's map and contact block. Null until a stop supplies them. */
  venue_address: string | null;
  venue_phone: string | null;
  venue_url: string | null;
  rental_cents: number;
  offering_cents: number;
  leg: string | null;
  status: string;
  notes: string | null;
  /** Four digits that open this stop's door and nothing else. */
  door_pin: string | null;
  /** Opens the parish coordinator's read-only page. */
  host_token: string | null;
  /** Seats kept off the web. The door can still sell them. */
  holds: number;
  /** The local partner who places sponsored seats with families. */
  partner_name: string | null;
  partner_confirmed: number;
  /** Sponsored seats the partner has placed, and the unclaimed ones let go at showtime. */
  sponsor_claimed: number;
  sponsor_released: number;
  /** Seats VIP may take, sold or comped. 0 = this stop has no VIP. */
  vip_cap: number;
  /** After this moment unclaimed VIP seats go back to general admission. */
  vip_release_at: string | null;
}

/**
 * Seats the web may still sell: the house, less the seats held back for
 * giveaways and the door, less what is sold, less the seats a Sponsor a
 * Family purchase has already taken out of the room.
 *
 * One definition because several pages show it — the stop, the leg page and
 * the tour listing — and a number that differs between them is a customer
 * asking why the page they clicked from said something else.
 */
export const seatsLeft = (
  e: Pick<EventRow, 'capacity' | 'holds'>,
  sold: number,
  sponsored = 0
): number => e.capacity - (e.holds ?? 0) - sold - sponsored;

/** VIP is on sale: the stop has a VIP block and the release date has not passed. */
export const vipOpen = (
  e: Pick<EventRow, 'vip_cap' | 'vip_release_at'>,
  now: number = Date.now()
): boolean => (e.vip_cap ?? 0) > 0 && (!e.vip_release_at || now < Date.parse(e.vip_release_at));

/**
 * One pool, three questions.
 *
 * `left`     every seat the web may still sell, whatever kind
 * `vipLeft`  VIP seats still available: unclaimed block seats, and no more
 *            than the pool has
 * `gaLeft`   general seats still available: the pool, less the VIP seats
 *            still being kept for VIP — until the release date, when they
 *            are simply part of the pool again
 */
export function seatPool(
  e: Pick<EventRow, 'capacity' | 'holds' | 'vip_cap' | 'vip_release_at'>,
  sold: number,
  sponsored: number,
  vipSold: number,
  now: number = Date.now()
): { left: number; vipLeft: number; gaLeft: number } {
  const left = Math.max(0, seatsLeft(e, sold, sponsored));
  const open = vipOpen(e, now);
  const unclaimed = open ? Math.max(0, e.vip_cap - vipSold) : 0;
  return { left, vipLeft: Math.min(unclaimed, left), gaLeft: Math.max(0, left - unclaimed) };
}

/**
 * What a VIP ticket includes. The checkout card, the premiere page and the
 * ticket email all read this, so they cannot promise different things.
 */
export const VIP = {
  /** Where the seats are, for the ticket email's VIP box. */
  seats: 'Center block, around row D',
  includes: [
    'The best seats in the house — the center block around row D',
    'Seat cards with your guests’ names',
    'Ushered in before general doors',
    'Step-and-repeat red carpet photos',
    'An autographed poster',
    'The private VIP afterparty at Minervas, after the Q&A',
  ],
  /** Where and when the afterparty is, for the checkout card and the ticket email. */
  afterparty:
    'Afterparty: Minervas, 301 S Phillips Ave — across the street from the State Theatre. Roughly 8:15–9:30pm, cash bar.',
} as const;

/**
 * The big "N tickets left" appears once this few remain. Above it a number is
 * information, not urgency — "540 tickets left" in a 670-seat house tells
 * nobody to hurry — and a counter that shouts at everyone stops being believed.
 */
export const URGENCY_AT = 100;

/**
 * Sponsor a Family.
 *
 * Seats bought for foster and adoptive families and handed to a local
 * partner to place, anonymously. A purchase of seats for distribution, not
 * a donation — nothing here or anywhere else calls it tax-deductible. The
 * checkout copy is the headline and the one line below and nothing more;
 * the rest lives in the one-pager.
 */
export const SPONSOR = {
  headline: 'Sponsor a Family',
  line: 'Send a foster or adoptive family to this screening — free for them, covered by you.',
  tiers: [
    { id: 'one', name: 'One Family', cents: 6000, seats: 4, partnerOnly: false },
    { id: 'five', name: 'Five Families', cents: 30000, seats: 20, partnerOnly: false },
    /** Only where a local partner is confirmed to place fifty seats. */
    { id: 'block', name: 'The Whole Block', cents: 75000, seats: 50, partnerOnly: true },
  ],
  /** Sponsored seats per screening. Beyond this a house cannot place them. */
  capPerStop: 50,
  maxQty: 12,
} as const;

export type SponsorTier = (typeof SPONSOR.tiers)[number];
export const sponsorTier = (id: unknown): SponsorTier | null =>
  SPONSOR.tiers.find((t) => t.id === String(id)) ?? null;

/** "a foster or adoptive family" / "3 foster or adoptive families" — for the thank-you. */
export function sponsorFamilies(tier: SponsorTier, qty: number): string {
  if (tier.id === 'block') return 'foster and adoptive families across the house';
  const families = tier.id === 'five' ? 5 * qty : qty;
  return families === 1 ? 'a foster or adoptive family' : `${families} foster or adoptive families`;
}

/**
 * Sales tax, through Stripe Tax, when the tour is ready for it.
 *
 * Off unless BOXOFFICE_TAX is 'true', because enabling automatic tax on a
 * Checkout session fails outright if Stripe Tax has not been switched on in
 * the dashboard — and a tour that cannot sell a ticket is worse than one
 * that owes a state a form.
 *
 * Tickets use Stripe's own default for ticket sales (General – Services) and
 * merch the general tangible-goods code. The admission-specific codes need a
 * venue location on every line item that Checkout cannot carry; for a state
 * with a venue-sourced amusement tax, that is the thing to come back for.
 */
export function taxConfig(): { enabled: boolean; ticket: string; merch: string } {
  const e = env as unknown as Record<string, string | undefined>;
  return {
    enabled: e.BOXOFFICE_TAX === 'true',
    ticket: e.BOXOFFICE_TAX_CODE_TICKET || 'txcd_20030000',
    merch: e.BOXOFFICE_TAX_CODE_MERCH || 'txcd_99999999',
  };
}

/** What the browser posts: a basket of SKUs, with sizes where they matter. */
export interface BasketLine {
  sku: string;
  qty: number;
  size?: string | null;
}

export const money = (cents: number) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** Whole dollars, for headline figures where cents are noise. */
export const dollars = (cents: number) =>
  (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  });

export const parseConsumes = (p: Pick<Product, 'consumes'>): Record<string, number> => {
  if (!p.consumes) return {};
  try {
    const v = JSON.parse(p.consumes) as Record<string, number>;
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};

/**
 * Stripe's secret key for the box office, with an interlock.
 *
 * The donation flow already runs on a live key. A tour that is still being
 * rehearsed must not be able to charge a real card because somebody tapped a
 * seed event on their phone — so a live key is refused unless BOXOFFICE_LIVE
 * is explicitly 'true'. Test first is the default, not the discipline.
 */
export function stripeKey(): { key: string | null; live: boolean; error?: string } {
  const e = env as unknown as Record<string, string | undefined>;
  const key = e.BOXOFFICE_STRIPE_SECRET_KEY || e.STRIPE_SECRET_KEY || null;
  if (!key) return { key: null, live: false, error: 'No Stripe key configured.' };

  const live = key.startsWith('sk_live_');
  if (live && e.BOXOFFICE_LIVE !== 'true') {
    return {
      key: null,
      live,
      error:
        'Refusing a live Stripe key: set BOXOFFICE_LIVE=true when the tour is really selling, ' +
        'or set BOXOFFICE_STRIPE_SECRET_KEY to an sk_test_ key.',
    };
  }
  return { key, live };
}

/** 10 unambiguous characters. No O/0, no I/1/L — these get read aloud at a door. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export function newTicketCode(): string {
  const b = new Uint8Array(10);
  crypto.getRandomValues(b);
  return [...b].map((x) => ALPHABET[x % ALPHABET.length]).join('');
}

/**
 * Price a basket on the server.
 *
 * The browser sends SKUs and quantities. It does not send prices — a price
 * posted from a phone is a suggestion, not a fact.
 */
export interface PricedLine extends BasketLine {
  name: string;
  unit_price_cents: number;
  admits: number;
  kind: ProductKind;
}

export interface Priced {
  lines: PricedLine[];
  subtotal_cents: number;
  discount_cents: number;
  total_cents: number;
  admits: number;
  error?: string;
}

export function priceBasket(
  basket: BasketLine[],
  products: Map<string, Product>,
  offered: Map<string, number | null>,
  promo?: { kind: string; value: number } | null
): Priced {
  const lines: PricedLine[] = [];
  let subtotal = 0;
  let admits = 0;

  for (const raw of basket) {
    const qty = Math.floor(Number(raw.qty));
    if (!Number.isFinite(qty) || qty < 1) continue;
    if (qty > ORDER_MAX) {
      return fail(`Orders are limited to ${ORDER_MAX} of one item. For a bigger group, write to ${GROUP_CONTACT}.`);
    }

    const p = products.get(raw.sku);
    if (!p) return fail(`Unknown item: ${raw.sku}`);
    if (!offered.has(raw.sku)) return fail(`${p.name} isn’t offered at this stop.`);

    // Override first, catalogue second. Never the posted value.
    const unit = offered.get(raw.sku) ?? p.price_cents;

    let size: string | null = null;
    if (p.needs_size) {
      size = String(raw.size ?? '').toUpperCase();
      if (!(TOUR.sizes as readonly string[]).includes(size)) {
        return fail(`Pick a size for ${p.name}.`);
      }
    }

    subtotal += unit * qty;
    admits += p.admits * qty;
    lines.push({
      sku: p.sku,
      qty,
      size,
      name: p.name,
      unit_price_cents: unit,
      admits: p.admits,
      kind: p.kind,
    });
  }

  if (!lines.length) return fail('Nothing selected.');

  // A code discounts what the partner sent people to buy. VIP has its own
  // price and its own cost (the afterparty), so it stays at $35 whatever code
  // is in the basket.
  const discountable = lines.filter((l) => l.sku !== 'vip').reduce((n, l) => n + l.unit_price_cents * l.qty, 0);
  let discount = 0;
  if (promo && promo.kind === 'percent' && promo.value > 0) {
    // Floor, so rounding never invents money the card did not take.
    discount = Math.floor((discountable * Math.min(promo.value, 100)) / 100);
  } else if (promo && promo.kind === 'fixed' && promo.value > 0) {
    discount = Math.min(promo.value, discountable);
  }

  return {
    lines,
    subtotal_cents: subtotal,
    discount_cents: discount,
    total_cents: subtotal - discount,
    admits,
  };

  function fail(error: string): Priced {
    return { lines: [], subtotal_cents: 0, discount_cents: 0, total_cents: 0, admits: 0, error };
  }
}

/**
 * What a stop actually made.
 *
 * Written out rather than left to a SQL expression because every line of it
 * is a promise to somebody: the house gets its rental, Stripe takes its cut,
 * and the parish is told a tithe figure that has to survive being checked.
 */
export interface StopReport {
  gross_cents: number;
  discount_cents: number;
  refunded_cents: number;
  fees_cents: number;
  rental_cents: number;
  /** Gross, less refunds, less what Stripe took, less the house. */
  net_cents: number;
  /** Ten per cent of net — and zero when the stop lost money. */
  tithe_cents: number;
  /** The free-will offering in cash, counted by hand after the night. */
  offering_cents: number;
  /** Free-will offerings by card through the QR, less any refunded. */
  offering_card_cents: number;
  /** What Stripe took on those card gifts. */
  offering_fees_cents: number;
  /** How many people gave by card. */
  offerings: number;
  /** Cash counted plus card gifts less the fee: what is handed over. */
  offering_passed_cents: number;
  /** What the parish is owed for the night: the tithe plus the offering. */
  parish_cents: number;
  /** What the tour keeps once the tithe is out. Offerings pass straight on. */
  retained_cents: number;
  attendees: number;
  checked_in: number;
  /** Seats given away. Inside attendees; outside gross. */
  comp_seats: number;
  /** Seats an unpaid group invoice is holding. Counted against capacity. */
  reserved_admits: number;
  /** Sales tax Stripe collected. Remitted, not revenue. */
  tax_cents: number;
  tithe_paid_cents: number;
  offering_paid_cents: number;
  rental_paid_cents: number;
  /** What the parish is still owed: the tithe and offering less what went out. */
  parish_due_cents: number;
  revenue_per_attendee_cents: number;
}

export function stopReport(input: {
  gross_cents: number;
  discount_cents: number;
  refunded_cents: number;
  fees_cents: number;
  rental_cents: number;
  offering_cents: number;
  offering_card_cents: number;
  offering_fees_cents: number;
  offerings: number;
  attendees: number;
  checked_in: number;
  comp_seats: number;
  reserved_admits: number;
  tax_cents: number;
  tithe_paid_cents: number;
  offering_paid_cents: number;
  rental_paid_cents: number;
}): StopReport {
  const net =
    input.gross_cents - input.refunded_cents - input.fees_cents - input.rental_cents;

  // A stop that loses money does not generate a tithe. Ten per cent of a
  // negative number is a refund request, not a gift.
  const tithe = net > 0 ? Math.round((net * TOUR.tithePercent) / 100) : 0;

  // The free-will offering is collected on the parish's behalf and handed
  // over whole, so it is reported but never added to what the tour keeps.
  // A card gift is handed over less only what Stripe took on it — the tour
  // neither pockets the fee nor eats it.
  const passed = input.offering_cents + input.offering_card_cents - input.offering_fees_cents;

  return {
    ...input,
    net_cents: net,
    tithe_cents: tithe,
    offering_passed_cents: passed,
    parish_cents: tithe + passed,
    parish_due_cents: tithe + passed - input.tithe_paid_cents - input.offering_paid_cents,
    retained_cents: net - tithe,
    revenue_per_attendee_cents: input.attendees
      ? Math.round((input.gross_cents - input.refunded_cents) / input.attendees)
      : 0,
  };
}

/**
 * A CSV cell: quoted, and anything a spreadsheet would execute defused.
 *
 * A leading - is deliberately *not* defused when the cell is a plain number.
 * This is a money export and negative numbers are the whole point of a loss
 * column; prefixing them with an apostrophe turns every one into text and
 * breaks the sums the accountant is opening this to do. `-291.17` stays a
 * number, `-cmd|'/c calc'!A1` does not.
 */
const NUMERIC = /^-?\d+(\.\d+)?$/;
export const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+@\t\r]/.test(s) || (s.startsWith('-') && !NUMERIC.test(s))) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

export const csv = (head: string[], rows: unknown[][]) =>
  '﻿' + [head.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n');

/** 7:30 PM · Fri 12 Mar 2027, in the stop's own offset. */
export function showTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const m = iso.match(/([+-]\d{2}):?(\d{2})$/);
  const offsetMin = m ? (m[1].startsWith('-') ? -1 : 1) * (Number(m[1].slice(1)) * 60 + Number(m[2])) : 0;
  const local = new Date(d.getTime() + offsetMin * 60_000);
  const date = local.toLocaleDateString('en-US', {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
  const time = local.toLocaleTimeString('en-US', {
    hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
  });
  return `${time} · ${date}`;
}
