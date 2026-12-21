/**
 * Module 4 — Instant Quote & Follow-Up (optional).
 *
 * - POST /quote accepts a new quote request (secured by TRIGGER_SECRET via
 *   ?secret= or the x-trigger-secret header), drafts an instant response via
 *   Gemini, emails it via Brevo when an email is provided, and stores the
 *   request in `quotes`.
 * - runFollowUpBatch sends one polite follow-up to quotes still 'new'/'sent'
 *   after 48 hours, up to followup_count < 2. Runs daily with the outreach
 *   cron or via GET /trigger/followups?secret=...
 */

import {
  BATCH_SIZE,
  Env,
  SENDER_COMPANY,
  SENDER_SITE,
  buildWaLink,
  geminiJson,
  geminiText,
  has,
  json,
  sendBrevoEmail,
  supabaseGet,
  supabasePatch,
  supabasePost,
} from "./shared";

interface Quote {
  id: string;
  client_name: string | null;
  client_email: string | null;
  client_phone: string | null;
  service_type: string | null;
  specs: string | null;
  estimated_price: string | null;
  status: string;
  followup_count: number | null;
  last_contacted_at: string | null;
  wa_link: string | null;
  created_at: string;
}

interface QuoteRequestBody {
  client_name?: string;
  client_email?: string;
  client_phone?: string;
  service_type?: string;
  specs?: string;
}

interface QuoteDraft {
  response_subject: string;
  response_body: string;
  estimated_price: string;
  wa_message: string;
}

function buildQuotePrompt(q: {
  client_name: string;
  client_email?: string | null;
  client_phone?: string | null;
  service_type: string;
  specs?: string | null;
}): string {
  return `You are the sales assistant for ${SENDER_COMPANY} (${SENDER_SITE}), a Lagos, Nigeria company and one flexible partner for day-to-day office equipment, printing, and digital needs.

Core service pillars:
- Office equipment supply and Sharp copier sales, repair, and maintenance contracts
- Commercial printing (business cards, flyers, banners, packaging, branding)
- Custom web design, digital services, and school management / learning portals

A prospective client just requested a quote:
- Name: ${q.client_name}
- Service: ${q.service_type}
- Details: ${q.specs ?? "not specified"}
- Location: Lagos (assume greater Lagos area unless stated otherwise)

Choose the single service angle that best fits the requested service and details. Briefly show how it eases the client's practical day-to-day need. Naturally mention that Turnjoy can be one partner for their print, office equipment, and digital needs, and offers flexible payment arrangements to fit their budget. Do not list every service as a pitch.

Return STRICT JSON ONLY (no markdown fences):
{
  "response_subject": "<short natural subject line, max 6 words>",
  "response_body": "<a warm instant-reply email, plain text, 3-4 short lines total including the link: line 1 thanks them and confirms the requested service; line 2 explains its practical benefit and gives a realistic ballpark price RANGE in Naira (e.g. 'roughly ₦25,000 - ₦45,000 depending on quantity/finish') clearly labelled as an estimate; line 3 naturally mentions Turnjoy as one partner for print, office equipment, and digital needs, flexible payment arrangements, that a final quote follows after a few details, and a low-pressure yes/no question; the final line contains only this exact WhatsApp link, with no trailing punctuation: https://wa.me/${"WHATSAPP_NUMBER_PLACEHOLDER"}",
  "estimated_price": "<the same ballpark range in Naira, short, e.g. '₦25,000 - ₦45,000'>",
  "wa_message": "<a short 2-line WhatsApp message the client can use to continue the conversation: greet, reference their ${q.service_type} request, ask one clarifying question>"
}

Rules: realistic Nigerian market prices; plain text only; no HTML, markdown, or signature; warm, brief, human; do not invent facts; valid JSON output.`;
}

export async function handleQuote(request: Request, env: Env, url: URL): Promise<Response> {
  // Auth handled by caller via authorizedRequest; re-check cheaply here.
  const authed =
    url.searchParams.get("secret") === env.TRIGGER_SECRET ||
    request.headers.get("x-trigger-secret") === env.TRIGGER_SECRET;
  if (!authed) return json({ ok: false, error: "Unauthorized" }, 401);

  if (!has(env.GEMINI_API_KEY)) {
    console.log("[quotes] skipped: GEMINI_API_KEY not configured");
    return json({ ok: false, error: "GEMINI_API_KEY not configured" }, 503);
  }

  let body: QuoteRequestBody;
  try {
    body = (await request.json()) as QuoteRequestBody;
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }

  if (!body.client_name?.trim() || !body.service_type?.trim()) {
    return json(
      { ok: false, error: "client_name and service_type are required" },
      400
    );
  }

  const normalized = {
    client_name: body.client_name.trim(),
    client_email: body.client_email?.trim() || null,
    client_phone: body.client_phone?.trim() || null,
    service_type: body.service_type.trim(),
    specs: body.specs?.trim() || null,
  };

  let draft: QuoteDraft;
  try {
    draft = await geminiJson<QuoteDraft>(
      env,
      buildQuotePrompt(normalized).replace(
        /WHATSAPP_NUMBER_PLACEHOLDER/g,
        env.WHATSAPP_NUMBER
      )
    );
  } catch (err) {
    return json(
      { ok: false, error: `Gemini failed: ${err instanceof Error ? err.message : String(err)}` },
      502
    );
  }

  const waLink = buildWaLink(normalized.client_phone, draft.wa_message);
  const now = new Date().toISOString();

  // Send the instant reply if we have an email address.
  let emailed = false;
  let emailError: string | null = null;
  if (normalized.client_email && has(env.BREVO_API_KEY)) {
    try {
      await sendBrevoEmail(
        env,
        normalized.client_email,
        draft.response_subject,
        draft.response_body
      );
      emailed = true;
    } catch (err) {
      emailError = err instanceof Error ? err.message : String(err);
      console.error(`[quotes] Brevo send failed: ${emailError}`);
    }
  }

  const inserted = await supabasePost<Quote[]>(env, `quotes`, [
    {
      client_name: normalized.client_name,
      client_email: normalized.client_email,
      client_phone: normalized.client_phone,
      service_type: normalized.service_type,
      specs: normalized.specs,
      estimated_price: draft.estimated_price,
      status: emailed ? "sent" : "new",
      followup_count: 0,
      last_contacted_at: emailed ? now : null,
      wa_link: waLink,
    },
  ]);

  return json({
    ok: true,
    quote_id: inserted[0]?.id ?? null,
    emailed,
    email_error: emailError,
    estimated_price: draft.estimated_price,
    wa_link: waLink,
  });
}

/* ------------------------------------------------------------------ */
/* Follow-up batch                                                    */
/* ------------------------------------------------------------------ */

export interface FollowUpSummary {
  due: number;
  sent: number;
  skipped?: string;
  errors: string[];
}

function buildFollowUpPrompt(q: Quote): string {
  return `You are the sales assistant for ${SENDER_COMPANY} (${SENDER_SITE}).

A prospective client requested a quote ${q.followup_count ?? 0} follow-up(s) ago and hasn't replied yet.
- Name: ${q.client_name ?? "there"}
- Service: ${q.service_type ?? "your request"}
- Details: ${q.specs ?? "not specified"}
- Estimated price quoted: ${q.estimated_price ?? "a ballpark range"}

Write ONE short, polite follow-up email (plain text, 3-4 lines): gently check in, offer to answer questions or adjust the quote, and end with a low-pressure yes/no question plus this exact WhatsApp link on the final line: https://wa.me/${"WHATSAPP_NUMBER_PLACEHOLDER"}.

Return STRICT JSON ONLY:
{
  "subject": "<short natural subject line, max 6 words>",
  "body": "<the follow-up email plain text>"
}`;
}

export async function runFollowUpBatch(env: Env): Promise<FollowUpSummary> {
  const summary: FollowUpSummary = { due: 0, sent: 0, errors: [] };

  if (!has(env.GEMINI_API_KEY) || !has(env.BREVO_API_KEY)) {
    const missing = [
      !has(env.GEMINI_API_KEY) ? "GEMINI_API_KEY" : null,
      !has(env.BREVO_API_KEY) ? "BREVO_API_KEY" : null,
    ]
      .filter(Boolean)
      .join(", ");
    console.log(`[followups] skipped: ${missing} not configured`);
    summary.skipped = missing;
    return summary;
  }

  const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

  const quotes = await supabaseGet<Quote[]>(
    env,
    `quotes?status=in.(new,sent)&client_email=not.is.null` +
      `&followup_count=lt.2` +
      `&or=(last_contacted_at.lt.${cutoff},last_contacted_at.is.null)` +
      `&created_at.lt.${cutoff}` +
      `&select=*&order=created_at.asc&limit=${BATCH_SIZE}`
  );
  summary.due = quotes.length;

  for (const q of quotes) {
    try {
      const draft = await geminiJson<{ subject: string; body: string }>(
        env,
        buildFollowUpPrompt(q).replace(/WHATSAPP_NUMBER_PLACEHOLDER/g, env.WHATSAPP_NUMBER)
      );

      if (q.client_email) {
        await sendBrevoEmail(env, q.client_email, draft.subject, draft.body);
      }

      await supabasePatch(env, `quotes?id=eq.${q.id}`, {
        followup_count: (q.followup_count ?? 0) + 1,
        last_contacted_at: new Date().toISOString(),
        status: "sent",
      });
      summary.sent++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      summary.errors.push(`${q.client_name ?? q.id}: ${msg}`);
      console.error(`[followups] failed for quote ${q.id}: ${msg}`);
    }
  }

  return summary;
}
