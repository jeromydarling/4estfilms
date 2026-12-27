import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { isAdmin } from '../../../../lib/admin';
import { SITE } from '../../../../lib/email';

export const prerender = false;

/**
 * An image for an email, from the editor's picture button.
 *
 * Stored under email/ in the media bucket and served by /media/, which is
 * public — an email's pictures have to load in somebody's inbox. Nothing
 * private is ever put here. Only the formats a mail client shows, and a size
 * that will not make the email heavy.
 */
const TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const MAX = 2_500_000;
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export const POST: APIRoute = async ({ request, url }) => {
  if (!(await isAdmin(request, url))) return new Response('not found', { status: 404 });
  const bucket = (env as unknown as { MEDIA?: R2Bucket }).MEDIA;
  if (!bucket) return json({ ok: false, error: 'Image storage is not available.' }, 503);

  let file: File | null = null;
  try {
    const f = await request.formData();
    const v = f.get('file');
    if (v instanceof File) file = v;
  } catch {
    /* falls through */
  }
  if (!file) return json({ ok: false, error: 'No picture came through.' }, 400);
  const ext = TYPES[file.type];
  if (!ext) return json({ ok: false, error: 'Use a JPG, PNG, WebP or GIF.' }, 415);
  if (file.size > MAX) return json({ ok: false, error: 'That picture is over 2.5 MB — shrink it first.' }, 413);

  const rand = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const key = `email/${Date.now().toString(36)}-${rand}.${ext}`;
  await bucket.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: file.type } });
  return json({ ok: true, url: `${SITE}/media/${key}` });
};
