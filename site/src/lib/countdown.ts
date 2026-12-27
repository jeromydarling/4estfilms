import { env } from 'cloudflare:workers';
import { showTime } from './boxoffice';
import { layout, newToken, SITE } from './email';
import { plainOf, sanitizeRich } from './richtext';

/**
 * The countdown emails: who gets which, what they say, and how they are built.
 *
 * Three audiences, four steps. The wording of each is editable in the admin
 * and stored in bo_templates; with no row stored, the defaults below are
 * used, so the first countdown goes out correctly without anyone editing.
 */

export const SEGMENTS = [
  { id: 'ga', label: 'General audience', who: 'Ticket holders without VIP — including comps' },
  { id: 'vip', label: 'VIP', who: 'Anyone with a VIP seat on their order' },
  { id: 'donor', label: 'Donors & sponsors', who: 'Gave a free-will offering by card at the stop, or sponsored families, and have no ticket' },
] as const;
export type Segment = (typeof SEGMENTS)[number]['id'];
export const STEPS = [14, 7, 3, 1] as const;
export type Step = (typeof STEPS)[number];

export const isSegment = (v: unknown): v is Segment => SEGMENTS.some((s) => s.id === v);
export const isStep = (v: unknown): v is Step => STEPS.some((s) => s === Number(v));

/** What an editor may put in a subject, heading or body, with what it becomes. */
export const TAGS = [
  ['first_name', 'First name (or “friend”)'],
  ['name_comma', '“, Alex” — empty when we have no name'],
  ['title', 'Film title'],
  ['venue', 'Venue'],
  ['city', 'City'],
  ['when', 'Date and showtime — “Mon, Jan 25, 2027 at 6:15 PM”'],
  ['doors', 'Doors time — “5:00 PM”'],
] as const;

export interface Template { subject: string; heading: string; body_html: string; custom: boolean }

const DAYS: Record<Step, { head: string; subj: string }> = {
  14: { head: 'Two weeks to go{{name_comma}}.', subj: 'Two weeks to go' },
  7: { head: 'One week to go{{name_comma}}.', subj: 'One week to go' },
  3: { head: 'Three days to go{{name_comma}}.', subj: 'Three days to go' },
  1: { head: 'Tomorrow night{{name_comma}}.', subj: 'Tomorrow' },
};

const LEAD: Record<Segment, Record<Step, string>> = {
  ga: {
    14: '<p>{{title}} plays {{venue}} in {{city}} on {{when}}. Your tickets are below — the QR codes are your way in.</p>',
    7: '<p>One week from tonight, {{title}} plays {{venue}} in {{city}} — {{when}}. Your tickets are below.</p>',
    3: '<p>Three days until {{title}} at {{venue}}, {{city}} — {{when}}. Your tickets are below, ready for the door.</p>',
    1: '<p>{{title}} is tomorrow at {{venue}}, {{city}} — {{when}}. Your tickets are below.</p>',
  },
  vip: {
    14: '<p>{{title}} plays {{venue}} in {{city}} on {{when}}, and your VIP seats are waiting. Your tickets are below.</p>',
    7: '<p>One week from tonight: {{title}} at {{venue}}, {{city}} — {{when}}. Your VIP tickets are below.</p>',
    3: '<p>Three days until {{title}} at {{venue}}, {{city}} — {{when}}. Your VIP tickets are below.</p>',
    1: '<p>{{title}} is tomorrow at {{venue}}, {{city}} — {{when}}. Your VIP tickets are below.</p>',
  },
  donor: {
    14: '<p>Thank you for what you gave toward this night. {{title}} plays {{venue}} in {{city}} on {{when}}, and we would love to see you there.</p>',
    7: '<p>One week to go until {{title}} at {{venue}}, {{city}} — {{when}}. Thank you for what you gave toward the night.</p>',
    3: '<p>Three days until {{title}} at {{venue}}, {{city}} — {{when}}. Thank you for standing behind this night.</p>',
    1: '<p>{{title}} is tomorrow at {{venue}}, {{city}} — {{when}}. Thank you for standing behind it.</p>',
  },
};

const TAIL: Record<Segment, string> = {
  ga: '<p>Show a code at the door, on your phone or printed. If your battery dies we can find you by name.</p>',
  vip:
    '<h3>Your VIP evening</h3><ul>' +
    '<li>A reserved center section — the best seats in the house</li>' +
    '<li>An autographed poster</li>' +
    '<li>An invite to the private VIP afterparty at Minervas, 301 S Phillips Ave — across the street from the State Theatre. It starts around 9:00pm, cash bar.</li>' +
    '</ul><p>Show a code at the door, on your phone or printed. If your battery dies we can find you by name.</p>',
  donor: '<p>If you would like to be in the room, there may still be seats — the button below goes straight to tickets.</p>',
};

export function defaultTemplate(segment: Segment, step: Step): Template {
  return {
    subject: `${DAYS[step].subj} — {{title}}, {{city}}`,
    heading: DAYS[step].head,
    body_html: sanitizeRich(LEAD[segment][step] + TAIL[segment]),
    custom: false,
  };
}

export async function getTemplate(segment: Segment, step: Step): Promise<Template> {
  const row = await env.DB
    .prepare(`SELECT subject, heading, body_html FROM bo_templates WHERE segment = ?1 AND step = ?2`)
    .bind(segment, step)
    .first<{ subject: string; heading: string; body_html: string }>();
  return row ? { ...row, custom: true } : defaultTemplate(segment, step);
}

export interface Show {
  slug: string;
  title: string;
  venue: string;
  city: string;
  region: string | null;
  starts_at: string;
  doors_at: string | null;
}

/** "Sun, Jan 10, 2027 at 6:15 PM" — showTime puts the time first, which reads badly in a sentence. */
function dateAt(iso: string): string {
  const [t, d] = showTime(iso).split(' · ');
  return d ? `${d} at ${t}` : t;
}
const timeOf = (iso: string) => showTime(iso).split(' · ')[0];

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Swaps {{tags}} for their values. Unknown tags are left out, never printed. */
export function mergeTags(s: string, show: Show, name: string | null, html: boolean): string {
  const first = name?.trim().split(/\s+/)[0] || '';
  const v: Record<string, string> = {
    first_name: first || 'friend',
    name_comma: first ? `, ${first}` : '',
    title: show.title,
    venue: show.venue,
    city: `${show.city}${show.region ? `, ${show.region}` : ''}`,
    when: dateAt(show.starts_at),
    doors: show.doors_at ? timeOf(show.doors_at) : 'to be announced',
  };
  return s.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, k: string) => (k in v ? (html ? esc(v[k]) : v[k]) : ''));
}

/** Ticket QR codes, appended after the editable part for anyone holding tickets. */
function ticketBlock(codes: string[], sample: boolean): string {
  return codes
    .map(
      (code, i) => `
      <table role="presentation" width="100%" style="border-collapse:collapse;margin:0 0 18px;">
        <tr><td style="padding:14px;border:1px solid #d8cfbd;border-radius:6px;" align="center">
          <div style="font:600 11px/1.4 system-ui,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:#8b857a;">
            Admit one &middot; ${i + 1} of ${codes.length}
          </div>
          ${
            sample
              ? `<div style="margin:12px auto 8px;width:180px;height:180px;border:1px dashed #6c675e;color:#6c675e;font:12px/180px system-ui,sans-serif;">QR code</div>`
              : `<img src="${SITE}/boxoffice/qr/${esc(code)}.png" width="180" height="180" alt="Ticket ${esc(code)}" style="display:block;margin:12px auto 8px;width:180px;height:180px;" />`
          }
          <div style="font:600 18px/1.3 ui-monospace,Menlo,monospace;letter-spacing:.14em;color:#17110D;">${esc(code)}</div>
        </td></tr>
      </table>`
    )
    .join('');
}

export interface Built { subject: string; html: string; text: string }

export function buildCountdown(t: {
  template: Pick<Template, 'subject' | 'heading' | 'body_html'>;
  show: Show;
  name: string | null;
  codes: string[];
  segment: Segment;
  unsubscribeUrl: string;
  sample?: boolean;
}): Built {
  const { template, show, name } = t;
  const subject = mergeTags(template.subject, show, name, false).replace(/\s+/g, ' ').trim() || show.title;
  const heading = mergeTags(template.heading, show, name, false);
  // Merge in the sanitised body, then sanitise again: a tag value cannot add markup.
  const body = sanitizeRich(mergeTags(sanitizeRich(template.body_html), show, name, true));
  const tickets = t.codes.length ? ticketBlock(t.codes, !!t.sample) : '';
  const cta = t.segment === 'donor' ? { href: `${SITE}/boxoffice/${show.slug}/`, label: 'Get tickets' } : undefined;
  const place = `${esc(show.venue)}, ${esc(show.city)}`;
  const html = layout({
    preheader: plainOf(body).slice(0, 120),
    heading,
    body: body + tickets,
    cta,
    footer:
      `${place} &middot; 4est Films &middot; Independent Film Production<br>` +
      `<a href="${esc(t.unsubscribeUrl)}" style="color:#6c675e;">Stop these reminders</a>`,
  });
  const text =
    `${heading}\n\n${plainOf(body)}\n` +
    (t.codes.length ? `\nTicket codes:\n${t.codes.join('\n')}\n` : '') +
    (cta ? `\n${cta.label}: ${cta.href}\n` : '') +
    `\nStop these reminders: ${t.unsubscribeUrl}`;
  return { subject, html, text };
}

/** One unsubscribe token per address, made the first time we write to it. */
export async function mailToken(email: string): Promise<string> {
  const e = email.trim().toLowerCase();
  const have = await env.DB.prepare(`SELECT token FROM bo_mailtoken WHERE email = ?1`).bind(e).first<{ token: string }>();
  if (have) return have.token;
  const token = newToken();
  await env.DB.prepare(`INSERT OR IGNORE INTO bo_mailtoken (email, token) VALUES (?1, ?2)`).bind(e, token).run();
  const again = await env.DB.prepare(`SELECT token FROM bo_mailtoken WHERE email = ?1`).bind(e).first<{ token: string }>();
  return again?.token ?? token;
}

export const unsubscribeUrl = (token: string) => `${SITE}/unsubscribe?t=${token}`;

export async function optedOut(): Promise<Set<string>> {
  const r = await env.DB.prepare(`SELECT email FROM bo_optout`).all<{ email: string }>();
  return new Set((r.results ?? []).map((x) => x.email));
}
