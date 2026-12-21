/**
 * Turnjoy Innovation Services — Automated Marketing & Outreach Agent
 *
 * Modules (each skips gracefully when its secrets aren't configured):
 *   1. Email Outreach      — daily cold emails to `leads`          (src/outreach.ts)
 *   2. Social Media Manager — Mon/Wed/Fri post generation + publish + comment auto-reply
 *                                                          (src/social.ts)
 *   3. Maintenance Reminders — weekly Sharp copier/toner check-ins (src/maintenance.ts)
 *   4. Quotes & Follow-ups  — instant quote replies + 48h follow-ups (src/followups.ts)
 *
 * HTTP endpoints:
 *   GET  /trigger?secret=            run email outreach batch
 *   GET  /queue?secret=              today's emailed leads + wa.me links
 *   GET  /trigger/social?secret=     run one social post batch
 *   GET  /trigger/maintenance?secret= run maintenance reminders
 *   GET  /trigger/followups?secret=  run quote follow-ups
 *   POST /quote                      new quote request (?secret= or x-trigger-secret)
 *   GET  /webhook                    Meta webhook verification
 *   POST /webhook                    Meta comment events -> auto-reply
 *   GET  /images/:id.jpg             serve AI-generated social images
 */

import {
  Env,
  authorized,
  json,
  logModuleError,
  supabaseGet,
} from "./shared";
import { runOutreachBatch } from "./outreach";
import {
  runSocialBatch,
  handleWebhookVerify,
  handleWebhookPost,
  serveImage,
} from "./social";
import { runMaintenanceBatch } from "./maintenance";
import { handleQuote, runFollowUpBatch } from "./followups";
import { discoverLeadsIfQueueEmpty } from "./lead-discovery";

const CRON_OUTREACH = "0 8 * * *"; // 08:00 UTC / 09:00 WAT, daily
const CRON_MAINTENANCE = "0 9 * * 1"; // Mondays 09:00 UTC
const CRON_SOCIAL = "0 10 * * 1,3,5"; // Mon/Wed/Fri 10:00 UTC

function logSummary(module: string, summary: unknown): void {
  console.log(`[${module}] ${JSON.stringify(summary)}`);
}

async function runDailyOutreach(env: Env): Promise<{
  discovery: Awaited<ReturnType<typeof discoverLeadsIfQueueEmpty>>;
  outreach: Awaited<ReturnType<typeof runOutreachBatch>>;
}> {
  const discovery = await discoverLeadsIfQueueEmpty(env);
  const outreach = await runOutreachBatch(env);
  return { discovery, outreach };
}

export default {
  async scheduled(
    event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const jobs: Promise<void>[] = [];

    const run = (module: string, fn: () => Promise<unknown>) => {
      jobs.push(
        fn()
          .then((s) => logSummary(module, s))
          .catch((err) => logModuleError(module, err))
      );
    };

    if (event.cron === CRON_OUTREACH) {
      run("outreach", () => runDailyOutreach(env));
      run("followups", () => runFollowUpBatch(env));
    } else if (event.cron === CRON_MAINTENANCE) {
      run("maintenance", () => runMaintenanceBatch(env));
    } else if (event.cron === CRON_SOCIAL) {
      run("social", () => runSocialBatch(env));
    } else {
      // Unknown cron — run the daily-safe modules only.
      run("outreach", () => runOutreachBatch(env));
      run("followups", () => runFollowUpBatch(env));
    }

    ctx.waitUntil(Promise.all(jobs));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      /* ---------------- Images ---------------- */
      const imageMatch = path.match(/^\/images\/([0-9a-fA-F-]{36})\.jpg$/);
      if (request.method === "GET" && imageMatch) {
        return await serveImage(env, imageMatch[1]);
      }

      /* ---------------- Meta webhook ---------------- */
      if (path === "/webhook") {
        if (request.method === "GET") return handleWebhookVerify(url, env);
        if (request.method === "POST") return await handleWebhookPost(request, env);
        return json({ ok: false, error: "Method not allowed" }, 405);
      }

      /* ---------------- Quote intake (POST, secret via header or query) --- */
      if (path === "/quote") {
        if (request.method !== "POST") {
          return json({ ok: false, error: "Method not allowed" }, 405);
        }
        return await handleQuote(request, env, url);
      }

      /* ---------------- Manual triggers (GET, ?secret=) ------------------ */
      const PROTECTED_GET = new Set([
        "/trigger",
        "/queue",
        "/trigger/social",
        "/trigger/maintenance",
        "/trigger/followups",
      ]);

      if (PROTECTED_GET.has(path)) {
        if (request.method !== "GET") {
          return json({ ok: false, error: "Method not allowed" }, 405);
        }
        if (!authorized(url, env)) {
          return json({ ok: false, error: "Unauthorized" }, 401);
        }
        switch (path) {
          case "/trigger": {
            const summary = await runOutreachBatch(env);
            return json({ ok: true, ...summary });
          }
          case "/queue": {
            const startOfDay = new Date();
            startOfDay.setUTCHours(0, 0, 0, 0);
            const leads = await supabaseGet<Record<string, unknown>[]>(
              env,
              `leads?status=eq.emailed&sent_at=gte.${startOfDay.toISOString()}` +
                `&select=id,company_name,category,location,email,phone,email_subject,email_body,wa_link,sent_at` +
                `&order=sent_at.desc`
            );
            return json({ ok: true, count: leads.length, leads });
          }
          case "/trigger/social": {
            const summary = await runSocialBatch(env);
            return json({ ok: true, ...summary });
          }
          case "/trigger/maintenance": {
            const summary = await runMaintenanceBatch(env);
            return json({ ok: true, ...summary });
          }
          case "/trigger/followups": {
            const summary = await runFollowUpBatch(env);
            return json({ ok: true, ...summary });
          }
        }
      }

      /* ---------------- Root info / unknown routes ---------------------- */
      if (path === "/" && request.method === "GET") {
        return json({
          service: "turnjoy-outreach-agent",
          modules: ["outreach", "social", "maintenance", "followups"],
          endpoints: [
            "GET /trigger?secret=...",
            "GET /queue?secret=...",
            "GET /trigger/social?secret=...",
            "GET /trigger/maintenance?secret=...",
            "GET /trigger/followups?secret=...",
            "POST /quote (x-trigger-secret header or ?secret=)",
            "GET|POST /webhook",
            "GET /images/:id.jpg",
          ],
        });
      }

      return json({ ok: false, error: "Not found" }, 404);
    } catch (err) {
      return json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500
      );
    }
  },
};

