/**
 * Cleans the HTML the email editor produces.
 *
 * The editor is a browser contenteditable, which means whatever is in the
 * request is whatever a browser — or somebody with the admin password and a
 * terminal — chose to send. This keeps only a short list of tags and
 * attributes and rebuilds each one itself, with the inline styles a mail
 * client needs, so what reaches an inbox is never a string the editor wrote.
 *
 * No DOM here: it runs in a Worker. It tokenises, so nothing that looks like
 * a tag survives unless it is on the list, and an attribute value is only
 * ever copied after it has been checked and re-escaped.
 */

const SITE = 'https://4estfilms.studio';

const text = (s: string) =>
  s.replace(/&(?!(?:[a-z]+|#\d+|#x[0-9a-f]+);)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const P = 'margin:0 0 14px;';
const STYLE: Record<string, string> = {
  p: P,
  h2: "margin:26px 0 12px;font-family:Georgia,'Times New Roman',serif;font-size:24px;line-height:1.2;color:#f2ede3;font-weight:normal;",
  h3: "margin:22px 0 10px;font-family:Georgia,'Times New Roman',serif;font-size:19px;line-height:1.25;color:#f2ede3;font-weight:normal;",
  ul: 'margin:0 0 14px;padding-left:22px;',
  ol: 'margin:0 0 14px;padding-left:22px;',
  li: 'margin:0 0 6px;',
  blockquote: 'margin:0 0 14px;padding:2px 0 2px 14px;border-left:3px solid #96001f;color:#d6d0c4;',
  strong: 'color:#f2ede3;',
};
const RENAME: Record<string, string> = { b: 'strong', i: 'em', div: 'p', strike: 's' };
const KEEP = new Set(['p', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'strong', 'em', 'u', 's', 'a', 'img', 'br', 'hr']);
const VOID = new Set(['br', 'hr', 'img']);
const DROP_WHOLE = /<(script|style|iframe|object|embed|svg|math|form|textarea|select|template|noscript)\b[\s\S]*?<\/\1\s*>/gi;
// Headings other than h2/h3 and any other block become what they are closest to.
const MAP_HEAD: Record<string, string> = { h1: 'h2', h4: 'h3', h5: 'h3', h6: 'h3' };

function attrsOf(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] = unesc(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** A link we are willing to put in an email: web, mail or phone. Nothing that runs. */
export function safeHref(v: string): string | null {
  const s = v.trim().replace(/[\u0000-\u001f\u007f\s]+/g, '');
  if (/^https?:\/\/[^\s]+$/i.test(s)) return s;
  if (/^mailto:[^\s]+$/i.test(s)) return s;
  if (/^tel:[+\d().-]+$/i.test(s)) return s;
  if (s.startsWith('/') && !s.startsWith('//')) return SITE + s;
  return null;
}

/** An image from our own site only: uploaded through the editor, so it is ours to serve. */
export function safeSrc(v: string): string | null {
  const s = v.trim().replace(/[\u0000-\u001f\u007f\s]+/g, '');
  if (s.startsWith('/media/')) return SITE + s;
  if (s.startsWith(SITE + '/media/') || s.startsWith(SITE + '/brand/')) return s;
  return null;
}

export function sanitizeRich(input: string): string {
  const src = String(input ?? '').slice(0, 60_000).replace(/<!--[\s\S]*?-->/g, '').replace(DROP_WHOLE, '');
  const stack: string[] = [];
  let out = '';
  const closeTo = (name: string) => {
    const i = stack.lastIndexOf(name);
    if (i < 0) return;
    while (stack.length > i) out += `</${stack.pop()}>`;
  };

  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+|<)/g;
  for (const m of src.matchAll(re)) {
    if (m[4] !== undefined) {
      out += m[4] === '<' ? '&lt;' : text(m[4]);
      continue;
    }
    let name = m[2].toLowerCase();
    name = MAP_HEAD[name] ?? RENAME[name] ?? name;
    if (!KEEP.has(name)) continue;
    const closing = m[1] === '/';
    if (closing) {
      if (!VOID.has(name)) closeTo(name);
      continue;
    }
    const a = attrsOf(m[3] ?? '');
    if (name === 'br') { out += '<br>'; continue; }
    if (name === 'hr') { out += '<hr style="border:0;border-top:1px solid #23262b;margin:22px 0;">'; continue; }
    if (name === 'img') {
      const s = safeSrc(a.src ?? '');
      if (!s) continue;
      const alt = attr((a.alt ?? '').slice(0, 200));
      out += `<img src="${attr(s)}" alt="${alt}" style="display:block;max-width:100%;height:auto;border:0;margin:0 0 16px;">`;
      continue;
    }
    if (name === 'a') {
      const h = safeHref(a.href ?? '');
      if (!h) continue; // a link with no safe destination is just its words
      closeTo('a');
      stack.push('a');
      out += `<a href="${attr(h)}" style="color:#f2ede3;text-decoration:underline;">`;
      continue;
    }
    // A list item outside a list would be invalid mail; give it a list.
    if (name === 'li' && !stack.includes('ul') && !stack.includes('ol')) { stack.push('ul'); out += `<ul style="${STYLE.ul}">`; }
    // Block elements do not nest in a paragraph: close it first.
    if (['p', 'h2', 'h3', 'ul', 'ol', 'blockquote'].includes(name)) {
      const inP = stack.lastIndexOf('p');
      if (inP >= 0 && inP === stack.length - 1) closeTo('p');
    }
    stack.push(name);
    out += `<${name}${STYLE[name] ? ` style="${STYLE[name]}"` : ''}>`;
  }
  while (stack.length) out += `</${stack.pop()}>`;
  // Empty paragraphs the editor leaves behind add nothing.
  return out.replace(/<p style="[^"]*">(?:\s|<br>)*<\/p>/g, '').trim();
}

/** The words of an email body, for the preheader and the plain-text part. */
export function plainOf(html: string): string {
  return html
    .replace(/<img[^>]*alt="([^"]*)"[^>]*>/g, ' $1 ')
    .replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, '$2 ($1)')
    .replace(/<\/(p|h2|h3|li|blockquote|ul|ol)>/g, '\n\n')
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
