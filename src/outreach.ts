/**
 * Module 1 — B2B Email Outreach (core module).
 *
 * Daily: pulls up to 25 `status='new'` leads from Supabase, asks Gemini to
 * write a tailored cold email per lead, sends via Brevo, updates the row.
 */

import {
  BATCH_SIZE,
  Env,
  SENDER_COMPANY,
  SENDER_SITE,
  buildWaLink,
  geminiJson,
  has,
  sendBrevoEmail,
  supabaseGet,
  supabasePatch,
} from "./shared";

interface Lead {
  id: string;
  company_name: string | null;
  category: string | null;
  location: string | null;
  email: string | null;
  phone: string | null;
}

interface OutreachCopy {
  id: string;
  email_subject: string;
  email_body: string;
  wa_message: string;
}

export interface BatchSummary {
  fetched: number;
  sent: number;
  failed: number;
  errors: string[];
}

function buildGeminiPrompt(leads: Lead[], env: Env): string {
  const leadList = leads
    .map(
      (l, i) =>
        `${i + 1}. id="${l.id}" | company="${l.company_name ?? "unknown"}" | ` +
        `category="${l.category ?? "business"}" | location="${l.location ?? "Lagos"}"`
    )
    .join("\n");

  return `You are writing short, professional B2B cold outreach emails for ${SENDER_COMPANY}, a Lagos, Nigeria company (${SENDER_SITE}). Turnjoy is one flexible partner for day-to-day office equipment, printing, and digital needs.

Core service pillars:
- Office equipment supply and Sharp copier sales, repair, and maintenance contracts
- Commercial printing (business cards, flyers, banners, packaging, branding)
- Custom web design, digital services, and school management / learning portals

For EACH lead below, choose the single most relevant service angle for its business category and location. Briefly explain the real day-to-day headache that angle can ease: for schools, exam or handout delays from unreliable copiers, or admin stress through a custom school website or learning portal; for offices and hotels, copier downtime or print bottlenecks; for SMEs, professional branding, printing, or online presence. Do not list every service as a pitch.

LEADS:
${leadList}

Return STRICT JSON ONLY — a single array, no markdown fences, no commentary. Each element must be:
{
  "id": "<exact id from the list>",
  "email_subject": "<short natural subject line, max 6 words, no ALL-CAPS, no spam words like FREE/URGENT>",
  "email_body": "<3-4 short lines of plain text: open with a brief personalised reference to their company/category/location; explain how the single chosen service eases their day-to-day headache; naturally say Turnjoy is one partner for print, office equipment, and digital needs and offers flexible payment arrangements to fit their budget; end with a low-pressure yes/no question. The final line must contain only this exact WhatsApp link, with no trailing punctuation: https://wa.me/${env.WHATSAPP_NUMBER}",
  "wa_message": "<a short 2-line WhatsApp follow-up message the sender can paste manually: line 1 greets and names their company, line 2 offers one relevant service and asks if they are interested>"
}

Rules:
- Plain text inside email_body only — no HTML, no markdown, no signature.
- Do not invent facts about the lead. Keep it warm, brief, human, and focused on their practical needs.
- Do not mention internal product names.
- Output must be valid JSON parseable by JSON.parse.`;
}

export async function runOutreachBatch(env: Env): Promise<BatchSummary> {
  const summary: BatchSummary = { fetched: 0, sent: 0, failed: 0, errors: [] };

  if (!has(env.GEMINI_API_KEY)) {
    console.log("[outreach] skipped: GEMINI_API_KEY not configured");
    return summary;
  }

  const leads = await supabaseGet<Lead[]>(
    env,
    `leads?status=eq.new&email=not.is.null` +
      `&select=id,company_name,category,location,email,phone` +
      `&order=created_at.asc&limit=${BATCH_SIZE}`
  );
  summary.fetched = leads.length;
  if (leads.length === 0) return summary;

  let copies: OutreachCopy[];
  try {
    copies = await geminiJson<OutreachCopy[]>(env, buildGeminiPrompt(leads, env));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Leave leads as 'new' so the next run retries.
    summary.errors.push(`Gemini batch failed: ${msg}`);
    return summary;
  }

  const copyById = new Map(copies.map((c) => [c.id, c]));

  // Send emails sequentially to stay well under Brevo/Gemini rate limits.
  for (const lead of leads) {
    const copy = copyById.get(lead.id);
    const email = lead.email;
    if (!copy || !email) {
      summary.failed++;
      await supabasePatch(env, `leads?id=eq.${lead.id}`, {
        status: "failed",
        error_log: "No outreach copy generated or missing email",
      }).catch(() => {});
      continue;
    }

    try {
      await sendBrevoEmail(env, email, copy.email_subject, copy.email_body);
      const waLink = buildWaLink(lead.phone, copy.wa_message);
      await supabasePatch(env, `leads?id=eq.${lead.id}`, {
        email_subject: copy.email_subject,
        email_body: copy.email_body,
        wa_link: waLink,
        status: "emailed",
        sent_at: new Date().toISOString(),
        error_log: null,
      });
      summary.sent++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      summary.failed++;
      summary.errors.push(`${lead.company_name ?? lead.id}: ${msg}`);
      await supabasePatch(env, `leads?id=eq.${lead.id}`, {
        status: "failed",
        error_log: msg.slice(0, 1000),
      }).catch(() => {});
    }
  }

  return summary;
}
