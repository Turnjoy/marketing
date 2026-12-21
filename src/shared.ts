/**
 * Shared types and helpers for the Turnjoy outreach Worker.
 *
 * Graceful-skip convention: every module checks for the secrets it needs
 * via the `has()` helpers below and logs `[module] skipped: ...` instead of
 * throwing when optional configuration is absent.
 */

export interface Env {
  // ---- Core (required for the email outreach module) ----
  SUPABASE_URL: string;
  SUPABASE_SERVICE_KEY: string;
  GEMINI_API_KEY: string;
  BREVO_API_KEY: string;
  SENDER_EMAIL: string;
  SENDER_NAME: string;
  WHATSAPP_NUMBER: string; // international format, no "+"
  TRIGGER_SECRET: string;

  // ---- Optional: Social Media Manager ----
  META_ACCESS_TOKEN?: string;
  FB_PAGE_ID?: string;
  IG_USER_ID?: string;
  LINKEDIN_ACCESS_TOKEN?: string;
  LINKEDIN_PERSON_URN?: string;
  META_VERIFY_TOKEN?: string; // falls back to TRIGGER_SECRET

  // ---- Optional vars ----
  PUBLIC_BASE_URL?: string; // e.g. https://turnjoy-outreach-agent.you.workers.dev

  // ---- Cloudflare bindings ----
  AI?: Ai; // Workers AI binding from [ai] in wrangler.toml
}

export const BATCH_SIZE = 25;
export const GEMINI_MODEL = "gemini-2.0-flash-lite"; // free-tier friendly
export const SENDER_COMPANY = "Turnjoy Innovation Services";
export const SENDER_SITE = "https://www.turnjoy.com.ng";

export function has(value: string | undefined | null): value is string {
  return typeof value === "string" && value.length > 0;
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function authorized(url: URL, env: Env): boolean {
  return url.searchParams.get("secret") === env.TRIGGER_SECRET;
}

/** Auth for POST endpoints: accepts ?secret= or x-trigger-secret header. */
export function authorizedRequest(request: Request, url: URL, env: Env): boolean {
  if (authorized(url, env)) return true;
  return request.headers.get("x-trigger-secret") === env.TRIGGER_SECRET;
}

/* ------------------------------------------------------------------ */
/* Supabase REST helpers                                              */
/* ------------------------------------------------------------------ */

export function supabaseHeaders(env: Env): Record<string, string> {
  const headers: Record<string, string> = {
    apikey: env.SUPABASE_SERVICE_KEY,
    "Content-Type": "application/json",
    Prefer: "return=representation",
  };

  if (env.SUPABASE_SERVICE_KEY.startsWith("eyJ")) {
    headers.Authorization = `Bearer ${env.SUPABASE_SERVICE_KEY}`;
  }

  return headers;
}

export async function supabaseGet<T>(
  env: Env,
  path: string
): Promise<T> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    headers: supabaseHeaders(env),
  });
  if (!res.ok) {
    throw new Error(`Supabase GET ${path} failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as T;
}

export async function supabasePost<T>(
  env: Env,
  path: string,
  body: unknown
): Promise<T> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method: "POST",
    headers: supabaseHeaders(env),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Supabase POST ${path} failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as T;
}

export async function supabasePatch(
  env: Env,
  path: string,
  body: Record<string, unknown>
): Promise<void> {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method: "PATCH",
    headers: { ...supabaseHeaders(env), Prefer: "return=minimal" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Supabase PATCH ${path} failed: ${res.status} ${await res.text()}`);
  }
}

/* ------------------------------------------------------------------ */
/* Gemini helpers                                                     */
/* ------------------------------------------------------------------ */

async function callGemini(
  env: Env,
  prompt: string,
  jsonMode: boolean
): Promise<string> {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent` +
    `?key=${env.GEMINI_API_KEY}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.7,
        ...(jsonMode ? { responseMimeType: "application/json" } : {}),
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API error: ${res.status} ${await res.text()}`);
  }

  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  };
  const text = data.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? "")
    .join("");

  if (!text) throw new Error("Gemini returned empty response");
  return text;
}

/** Ask Gemini for strict JSON and parse it. */
export async function geminiJson<T>(env: Env, prompt: string): Promise<T> {
  const text = await callGemini(env, prompt, true);
  const cleaned = text.replace(/^```(?:json)?|```$/g, "").trim();
  return JSON.parse(cleaned) as T;
}

/** Ask Gemini for plain text. */
export async function geminiText(env: Env, prompt: string): Promise<string> {
  return callGemini(env, prompt, false);
}

/* ------------------------------------------------------------------ */
/* Brevo email helper                                                 */
/* ------------------------------------------------------------------ */

export function phoneToWaNumber(phone: string | null | undefined): string | null {
  if (!phone) return null;
  // Strip everything except digits; Nigerian local "0..." -> "234..."
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "234" + digits.slice(1);
  return digits.length >= 10 ? digits : null;
}

export function buildWaLink(phone: string | null | undefined, waMessage: string): string | null {
  const num = phoneToWaNumber(phone);
  if (!num) return null;
  return `https://wa.me/${num}?text=${encodeURIComponent(waMessage)}`;
}

export function htmlFromPlainText(body: string): string {
  const escaped = body
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const linked = escaped.replace(
    /(https:\/\/wa\.me\/\S+)/g,
    '<a href="$1">Chat with us on WhatsApp</a>'
  );
  return linked
    .split(/\n{2,}/)
    .map((para) => `<p>${para.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

export async function sendBrevoEmail(
  env: Env,
  toEmail: string,
  subject: string,
  body: string
): Promise<void> {
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": env.BREVO_API_KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      sender: { email: env.SENDER_EMAIL, name: env.SENDER_NAME },
      to: [{ email: toEmail }],
      subject,
      textContent: body,
      htmlContent: htmlFromPlainText(body),
    }),
  });

  if (!res.ok) {
    throw new Error(`Brevo error: ${res.status} ${await res.text()}`);
  }
}

/** Wrap a module run so failures are logged, never thrown to the cron/handler. */
export function logModuleError(module: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[${module}] error: ${msg}`);
}
