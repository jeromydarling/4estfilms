import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { isAdmin } from '../../../../lib/admin';
import {
  buildCountdown, defaultTemplate, getTemplate, isSegment, isStep, mailToken, unsubscribeUrl, type Show,
} from '../../../../lib/countdown';
import { send } from '../../../../lib/email';
import { sanitizeRich } from '../../../../lib/richtext';

export const prerender = false;

/**
 * Save, reset, preview and test-send a countdown email template.
 *
 * Preview and test use a real upcoming stop for the merge tags (or a sample
 * when there is none) and a sample ticket block, so what you see is what a
 * buyer gets. A test goes to the address typed, once, and is marked as a
 * test in the subject.
 */
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const SAMPLE: Show = {
  slug: 'sioux-falls-state', title: 'His Name Is Michael', venue: 'State Theatre', city: 'Sioux Falls',
  region: 'SD', starts_at: '2027-01-25T18:15:00-06:00', doors_at: '2027-01-25T17:00:00-06:00',
};

async function showForPreview(): Promise<Show> {
  const r = await env.DB
    .prepare(
      `SELECT slug, title, venue, city, region, starts_at, doors_at FROM bo_events
        WHERE status IN ('on_sale','closed') AND starts_at > datetime('now') ORDER BY starts_at LIMIT 1`
    )
    .first<Show>();
  return r ?? SAMPLE;
}

export const POST: APIRoute = async ({ request, url }) => {
  if (!(await isAdmin(request, url))) return new Response('not found', { status: 404 });

  let b: Record<string, unknown>;
  try {
    b = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ ok: false, error: 'Bad request.' }, 400);
  }
  const segment = b.segment;
  const step = Number(b.step);
  if (!isSegment(segment) || !isStep(step)) return json({ ok: false, error: 'Unknown audience or step.' }, 400);
  const action = String(b.action ?? '');

  if (action === 'reset') {
    await env.DB.prepare(`DELETE FROM bo_templates WHERE segment = ?1 AND step = ?2`).bind(segment, step).run();
    return json({ ok: true, template: defaultTemplate(segment, step) });
  }

  const subject = String(b.subject ?? '').trim().slice(0, 200);
  const heading = String(b.heading ?? '').trim().slice(0, 200);
  const body_html = sanitizeRich(String(b.body_html ?? ''));
  if (action !== 'load' && (!subject || !heading || !body_html)) {
    return json({ ok: false, error: 'A countdown email needs a subject, a heading and some words.' }, 422);
  }

  if (action === 'load') return json({ ok: true, template: await getTemplate(segment, step) });

  if (action === 'save') {
    await env.DB
      .prepare(
        `INSERT INTO bo_templates (segment, step, subject, heading, body_html, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))
         ON CONFLICT (segment, step) DO UPDATE SET subject = ?3, heading = ?4, body_html = ?5, updated_at = datetime('now')`
      )
      .bind(segment, step, subject, heading, body_html)
      .run();
    return json({ ok: true, body_html });
  }

  const show = await showForPreview();
  const sample = segment === 'donor' ? [] : ['SAMPLE1', ...(segment === 'vip' ? ['SAMPLE2'] : [])];
  const to = String(b.to ?? '').trim().toLowerCase();
  // A test carries a working unsubscribe link for the address it goes to;
  // a preview on screen carries a placeholder.
  const token = action === 'test' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) ? await mailToken(to) : '0'.repeat(32);
  const mail = buildCountdown({
    template: { subject, heading, body_html },
    show, name: 'Alex Rivera', codes: sample, segment, sample: true,
    unsubscribeUrl: unsubscribeUrl(token),
  });

  if (action === 'preview') return json({ ok: true, subject: mail.subject, html: mail.html });

  if (action === 'test') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return json({ ok: false, error: 'Type the address to send the test to.' }, 422);
    try {
      await send({
        to, subject: `[Test] ${mail.subject}`, html: mail.html, text: mail.text,
        token, campaign: 'boxoffice-countdown-test',
      });
    } catch (err) {
      console.error('countdown test send failed', err);
      return json({ ok: false, error: 'The test could not be sent. Check the address — mail to our own domain is refused.' }, 502);
    }
    return json({ ok: true });
  }
  return json({ ok: false, error: 'Unknown action.' }, 400);
};
