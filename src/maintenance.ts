/**
 * Module 3 — Sharp Copier Maintenance & Toner Reminder (optional).
 *
 * Schedule: Mondays 09:00 UTC via cron, or GET /trigger/maintenance?secret=...
 *
 * Finds `maintenance_clients` rows whose service is overdue
 * (now - last_service_date >= interval_days) and that haven't been reminded
 * in the last 30 days, drafts a short check-in via Gemini, emails it via
 * Brevo when an email exists, and stores a wa.me link for manual follow-up.
 */

import {
  BATCH_SIZE,
  Env,
  buildWaLink,
  geminiText,
  has,
  sendBrevoEmail,
  supabaseGet,
  supabasePatch,
} from "./shared";

interface MaintenanceClient {
  id: string;
  company_name: string | null;
  contact_name: string | null;
  machine_model: string | null;
  location: string | null;
  email: string | null;
  phone: string | null;
  last_service_date: string | null;
  interval_days: number | null;
  last_reminded_at: string | null;
  status: string | null;
}

export interface MaintenanceSummary {
  checked: number;
  reminded: number;
  emailed: number;
  skipped?: string;
  errors: string[];
}

const WHATSAPP_PLACEHOLDER = "WHATSAPP_NUMBER_PLACEHOLDER";

function buildReminderPrompt(c: MaintenanceClient): string {
  const model = c.machine_model ?? "Sharp copier";
  const company = c.company_name ?? "your office";
  const contact = c.contact_name ? ` ${c.contact_name}` : "";

  return `Write a short, professional preventive-maintenance reminder email for ${company} in Lagos, Nigeria.

Context:
- Contact: ${contact.trim() || "there"}
- Machine: ${model}
- Last service date: ${c.last_service_date ?? "not recorded"}
- Recommended service interval: ${c.interval_days ?? 90} days

The email should be plain text, 4-6 short lines:
1. Greet ${contact.trim() || "them"} and name the machine.
2. Mention it is due for a routine check-up / preventive service and/or toner restock.
3. Offer to schedule a visit at their convenience${c.location ? ` in ${c.location}` : ""}.
4. End with a low-pressure yes/no question like "Would Thursday or Friday suit you?"
5. Final line must be exactly this WhatsApp link: https://wa.me/${WHATSAPP_PLACEHOLDER}

Keep it warm, brief, and free of spam words. Output only the email body.`;
}

async function draftReminder(env: Env, c: MaintenanceClient): Promise<{ subject: string; body: string }> {
  const raw = await geminiText(env, buildReminderPrompt(c));
  const body = raw
    .replace(new RegExp(WHATSAPP_PLACEHOLDER, "g"), env.WHATSAPP_NUMBER)
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const subject = `Service check for your ${c.machine_model ?? "Sharp copier"}`.slice(0, 70);
  return { subject, body };
}

export async function runMaintenanceBatch(env: Env): Promise<MaintenanceSummary> {
  const summary: MaintenanceSummary = {
    checked: 0,
    reminded: 0,
    emailed: 0,
    errors: [],
  };

  if (!has(env.GEMINI_API_KEY) || !has(env.BREVO_API_KEY)) {
    const missing = [
      !has(env.GEMINI_API_KEY) ? "GEMINI_API_KEY" : null,
      !has(env.BREVO_API_KEY) ? "BREVO_API_KEY" : null,
    ]
      .filter(Boolean)
      .join(", ");
    console.log(`[maintenance] skipped: ${missing} not configured`);
    summary.skipped = missing;
    return summary;
  }

  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  // Clients whose next-service date has passed and not reminded in 30 days.
  // We filter the date math client-side per row since interval_days varies.
  const clients = await supabaseGet<MaintenanceClient[]>(
    env,
    `maintenance_clients?status=eq.active&select=*` +
      `&or=(last_reminded_at.is.null,last_reminded_at.lt.${thirtyDaysAgo})` +
      `&order=last_service_date.asc&limit=${BATCH_SIZE}`
  );

  const now = Date.now();
  const due = clients.filter((c) => {
    if (!c.last_service_date) return true; // never serviced -> due
    const interval = (c.interval_days ?? 90) * 24 * 60 * 60 * 1000;
    return now - new Date(c.last_service_date).getTime() >= interval;
  });
  summary.checked = due.length;

  for (const c of due) {
    try {
      const { subject, body } = await draftReminder(env, c);
      const waMessage = `Hello${c.contact_name ? ` ${c.contact_name}` : ""}, this is Turnjoy Innovation Services following up on the preventive service for your ${c.machine_model ?? "Sharp copier"} at ${c.company_name ?? "your office"}. Would you like us to schedule a visit?`;
      const waLink = buildWaLink(c.phone, waMessage);

      if (c.email) {
        await sendBrevoEmail(env, c.email, subject, body);
        summary.emailed++;
      }

      await supabasePatch(env, `maintenance_clients?id=eq.${c.id}`, {
        last_reminded_at: new Date().toISOString(),
      });
      summary.reminded++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      summary.errors.push(`${c.company_name ?? c.id}: ${msg}`);
      console.error(`[maintenance] reminder failed for ${c.id}: ${msg}`);
    }
  }

  return summary;
}
