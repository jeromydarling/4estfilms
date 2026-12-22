import type { APIRoute } from 'astro';
import { getEvent, quote, type SponsorPick } from '../../../lib/boxoffice-db';
import { stripeKey, taxConfig, type BasketLine } from '../../../lib/boxoffice';

export const prerender = false;

/**
 * Opens a Stripe Checkout session for a stop.
 *
 * Checkout gives us Apple Pay and Google Pay for free on the devices that
 * have them, and keeps every card number on Stripe's side of the fence —
 * which is the whole reason not to build a card form.
 *
 * The basket arrives as SKUs and quantities. Prices are looked up here.
 */

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export const POST: APIRoute = async ({ request, url }) => {
  let body: {
    slug?: string; basket?: BasketLine[]; promo?: string; email?: string; subscribe?: boolean;
    sponsor?: SponsorPick | null;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, error: 'bad request' }, 400);
  }

  const event = await getEvent(String(body.slug ?? ''));
  if (!event) return json({ ok: false, error: 'No such stop.' }, 404);
  if (event.status !== 'on_sale') {
    return json({ ok: false, error: 'Tickets for this stop aren’t on sale.' }, 409);
  }

  const q = await quote(event, Array.isArray(body.basket) ? body.basket : [], body.promo, {
    sponsor: body.sponsor ?? null,
  });
  if (!q.ok) return json({ ok: false, error: q.error, soldOut: q.soldOut }, 422);
  const { priced, promo, sponsor } = q;

  const { key, error: keyError } = stripeKey();
  if (!key) {
    console.error('boxoffice checkout blocked:', keyError);
    return json({ ok: false, error: 'Checkout isn’t available right now.' }, 503);
  }

  // The basket rides in Stripe metadata, which holds 500 characters a value.
  // Cut short it would be unreadable JSON and the paid order could not be
  // minted, so refuse here, before anyone pays.
  const basketJson = JSON.stringify(priced.lines.map((l) => [l.sku, l.qty, l.size ?? '']));
  if (basketJson.length > 480) {
    return json({ ok: false, error: 'That’s a lot of different items for one order. Split it into two orders?' }, 422);
  }

  const origin = url.origin;
  const form = new URLSearchParams({
    mode: 'payment',
    success_url: `${origin}/boxoffice/thanks/?session={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/boxoffice/${event.slug}/`,
    // The webhook dispatches on this; the rest tells it what was bought
    // without having to trust anything that comes back from the browser.
    'metadata[kind]': 'boxoffice',
    'metadata[event_id]': String(event.id),
    'metadata[event_slug]': event.slug,
    'phone_number_collection[enabled]': 'true',
    // Seats are not held while someone is at the card form, so the window is
    // kept short: a session left open overnight cannot be paid after the
    // house has sold out. (Stripe's minimum is 30 minutes.)
    expires_at: String(Math.floor(Date.now() / 1000) + 31 * 60),
  });

  // Names are how will-call works when a phone is dead, so they are required
  // rather than optional.
  form.set('custom_fields[0][key]', 'attendee_name');
  form.set('custom_fields[0][label][type]', 'custom');
  form.set('custom_fields[0][label][custom]', 'Name for will-call');
  form.set('custom_fields[0][type]', 'text');
  form.set('custom_fields[0][optional]', 'false');

  if (body.email) form.set('customer_email', String(body.email).slice(0, 254));
  // The buyer ticked "keep me posted". The webhook does the subscribing, so
  // an abandoned checkout never puts anybody on a list.
  if (body.subscribe === true) form.set('metadata[subscribe]', '1');

  const tax = taxConfig();
  if (tax.enabled) form.set('automatic_tax[enabled]', 'true');

  if (promo) {
    form.set('metadata[promo_code]', promo.code);
    form.set('metadata[promo_partner]', promo.partner.slice(0, 90));
  }

  // The basket goes in metadata so the webhook mints exactly what was priced
  // here, rather than re-deriving it from Stripe's line items.
  form.set('metadata[basket]', basketJson);

  priced.lines.forEach((l, i) => {
    form.set(`line_items[${i}][price_data][currency]`, 'usd');
    form.set(`line_items[${i}][price_data][unit_amount]`, String(l.unit_price_cents));
    form.set(
      `line_items[${i}][price_data][product_data][name]`,
      l.size ? `${l.name} (${l.size})` : l.name
    );
    form.set(
      `line_items[${i}][price_data][product_data][description]`,
      `${event.venue}, ${event.city} — ${event.starts_at.slice(0, 10)}`
    );
    form.set(`line_items[${i}][quantity]`, String(l.qty));
    if (tax.enabled) {
      // Tax on top of the price, not inside it, so a $15 ticket is a $15
      // ticket in every state and the report's gross means one thing.
      form.set(`line_items[${i}][price_data][tax_behavior]`, 'exclusive');
      form.set(
        `line_items[${i}][price_data][product_data][tax_code]`,
        l.kind === 'merch' ? tax.merch : tax.ticket
      );
    }
  });

  // Sponsor a Family: one more line on the same payment, one receipt. The
  // facts go on the session and on the payment itself, so Stripe's record
  // can be matched to ours without us in the middle. Seats bought for
  // distribution — nothing here says "donation".
  if (sponsor) {
    const i = priced.lines.length;
    const where = `${sponsor.stop.venue}, ${sponsor.stop.city}${sponsor.stop.region ? `, ${sponsor.stop.region}` : ''}`;
    form.set(`line_items[${i}][price_data][currency]`, 'usd');
    form.set(`line_items[${i}][price_data][unit_amount]`, String(sponsor.tier.cents));
    form.set(`line_items[${i}][price_data][product_data][name]`, `Sponsor a Family — ${sponsor.tier.name}`);
    form.set(
      `line_items[${i}][price_data][product_data][description]`,
      `${sponsor.tier.seats} sponsored seats for foster and adoptive families at ${where}`
    );
    form.set(`line_items[${i}][quantity]`, String(sponsor.qty));
    if (tax.enabled) {
      form.set(`line_items[${i}][price_data][tax_behavior]`, 'exclusive');
      form.set(`line_items[${i}][price_data][product_data][tax_code]`, tax.ticket);
    }
    const meta = {
      sponsor_tier: sponsor.tier.id,
      sponsor_qty: String(sponsor.qty),
      sponsor_seats: String(sponsor.seats),
      sponsor_stop_id: String(sponsor.stop.id),
      sponsor_stop: sponsor.stop.slug,
    };
    for (const [k, v] of Object.entries(meta)) {
      form.set(`metadata[${k}]`, v);
      form.set(`payment_intent_data[metadata][${k}]`, v);
    }
    // Only when the page already knows it; the webhook adds the address the
    // buyer actually typed into Checkout.
    if (body.email) form.set('payment_intent_data[metadata][buyer_email]', String(body.email).slice(0, 254));
  }

  // A percentage code is applied as a Stripe coupon so the buyer sees the
  // discount on Stripe's own page, not just in our total.
  if (priced.discount_cents > 0) {
    try {
      const coupon = await fetch('https://api.stripe.com/v1/coupons', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          amount_off: String(priced.discount_cents),
          currency: 'usd',
          duration: 'once',
          name: `Promo ${promo?.code ?? ''}`.trim(),
        }),
      });
      const c = (await coupon.json()) as { id?: string };
      if (c.id) form.set('discounts[0][coupon]', c.id);
    } catch (err) {
      // A failed coupon must not block a sale; it only costs the buyer the
      // visible line, and our own total still records the discount.
      console.error('boxoffice coupon failed', err);
    }
  }

  try {
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form,
    });
    const session = (await res.json()) as { url?: string; error?: { message?: string } };
    if (!res.ok || !session.url) {
      console.error('boxoffice session failed', session.error);
      return json({ ok: false, error: 'Could not start checkout. Try again?' }, 502);
    }
    return json({ ok: true, url: session.url });
  } catch (err) {
    console.error('stripe unreachable', err);
    return json({ ok: false, error: 'Could not start checkout. Try again?' }, 502);
  }
};
