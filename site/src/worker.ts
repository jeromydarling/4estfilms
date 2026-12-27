import { handle } from '@astrojs/cloudflare/handler';
import { send, HOUSE } from './lib/email';
import { runDigest } from './pages/api/admin/boxoffice/digest';
import { runNightly } from './pages/api/admin/boxoffice/nightly';
import { runReminders } from './pages/api/admin/boxoffice/reminders';

/**
 * The Worker's entry point.
 *
 * Everything the site serves goes through Astro's handler, unchanged. On top
 * of that the Worker runs its own schedule (the crons in wrangler.jsonc), so
 * the morning digest, the nightly summary and the countdown emails no longer
 * depend on anything outside Cloudflare — before this they were fired by
 * GitHub Actions presenting the admin password, and all three stopped the
 * day the password in GitHub and the one on the Worker stopped matching.
 *
 * A job that fails says so by email, because a silent failure is exactly how
 * three days of missing emails went unnoticed.
 */
const JOBS: Record<string, { name: string; run: () => Promise<Response> }> = {
  '45 12 * * *': { name: 'Morning digest', run: () => runDigest() },
  '15 3 * * *': { name: 'Nightly summary', run: () => runNightly() },
  '0 15 * * *': { name: 'Countdown emails', run: () => runReminders(false) },
};

async function alert(name: string, what: string) {
  try {
    await send({
      to: HOUSE,
      subject: `Scheduled job failed — ${name}`,
      html: `<p>${name} did not run: ${what.replace(/</g, '&lt;')}</p><p>Nothing was sent. It will try again at its next scheduled time.</p>`,
      text: `${name} did not run: ${what}\n\nNothing was sent. It will try again at its next scheduled time.`,
      campaign: 'scheduled-job-failed',
    });
  } catch (err) {
    console.error('could not send the job-failed alert', err);
  }
}

async function runJob(cron: string) {
  const job = JOBS[cron];
  if (!job) {
    console.error('scheduled: no job for cron', cron);
    return;
  }
  try {
    const res = await job.run();
    const body = await res.text();
    console.log(`scheduled ${job.name}: ${res.status} ${body.slice(0, 500)}`);
    if (!res.ok) await alert(job.name, `it answered ${res.status}: ${body.slice(0, 300)}`);
  } catch (err) {
    console.error(`scheduled ${job.name} threw`, err);
    await alert(job.name, err instanceof Error ? err.message : String(err));
  }
}

export default {
  fetch: handle,
  async scheduled(controller: ScheduledController, _env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runJob(controller.cron));
  },
} satisfies ExportedHandler<Env>;
