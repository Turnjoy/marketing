import { Env, has, supabaseGet, supabasePost } from "./shared";

const DISCOVERY_MODEL = "gemini-helium";
const DISCOVERY_LIMIT = 10;

interface LeadCandidate {
  company_name: string;
  category: string;
  location: string;
  email: string;
}

interface GroundingChunk {
  web?: { uri?: string };
}

interface GroundingSupport {
  segment?: { text?: string };
  groundingChunkIndices?: number[];
}

interface GroundingMetadata {
  groundingChunks?: GroundingChunk[];
  groundingSupports?: GroundingSupport[];
}

interface GeminiResponse {
  candidates?: {
    content?: { parts?: { text?: string }[] };
    groundingMetadata?: GroundingMetadata;
  }[];
}

interface DiscoveredLead extends LeadCandidate {
  source_url: string;
}

export interface LeadDiscoverySummary {
  queuedFound: boolean;
  candidates: number;
  inserted: number;
  rejected: number;
  mxFallbacks: number;
  skipped?: string;
}

interface MxLookupResult {
  hasMx: boolean | null;
}

const INVALID_LOCAL_PARTS = new Set([
  "abuse",
  "bounce",
  "daemon",
  "do-not-reply",
  "donotreply",
  "mailer-daemon",
  "no-reply",
  "noreply",
  "postmaster",
  "unsubscribe",
]);

const PLACEHOLDER_DOMAINS = new Set([
  "domain.com",
  "email.com",
  "example.com",
  "example.net",
  "example.org",
  "invalid",
  "localhost",
  "sample.com",
  "test.com",
  "yourdomain.com",
]);
const PLACEHOLDER_DOMAIN_LABELS = new Set([
  "domain",
  "example",
  "placeholder",
  "sample",
  "test",
  "yourdomain",
]);

const PERSONAL_EMAIL_DOMAINS = new Set([
  "aol.com",
  "gmail.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "outlook.com",
  "yahoo.com",
]);

const EMAIL_PATTERN =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCandidate(value: unknown): LeadCandidate | null {
  if (!isRecord(value)) return null;

  const companyName =
    typeof value.company_name === "string" ? value.company_name.trim() : "";
  const category = typeof value.category === "string" ? value.category.trim() : "";
  const location = typeof value.location === "string" ? value.location.trim() : "";
  const email = typeof value.email === "string" ? value.email.trim().toLowerCase() : "";

  if (
    !companyName ||
    companyName.length > 160 ||
    !category ||
    category.length > 100 ||
    !location ||
    location.length > 120 ||
    !/\blagos\b/i.test(location) ||
    !isDeliverableBusinessEmail(email)
  ) {
    return null;
  }

  return { company_name: companyName, category, location, email };
}

export function isDeliverableBusinessEmail(email: string): boolean {
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) return false;

  const [localPart, domain] = email.toLowerCase().split("@");
  if (!localPart || !domain) return false;

  const normalizedDomain = domain.replace(/\.$/, "");
  const domainLabels = normalizedDomain.split(".");
  if (
    INVALID_LOCAL_PARTS.has(localPart) ||
    PLACEHOLDER_DOMAINS.has(normalizedDomain) ||
    domainLabels.some((label) => PLACEHOLDER_DOMAIN_LABELS.has(label)) ||
    PERSONAL_EMAIL_DOMAINS.has(normalizedDomain) ||
    /\.(example|invalid|localhost|test)$/.test(normalizedDomain)
  ) {
    return false;
  }

  return true;
}

function parseCandidates(text: string): unknown[] {
  const cleaned = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  const parsed: unknown = JSON.parse(cleaned);
  if (!Array.isArray(parsed)) {
    throw new Error("Gemini lead discovery response was not a JSON array");
  }
  return parsed;
}

function groundedSourceForEmail(
  email: string,
  grounding: GroundingMetadata
): string | null {
  const chunks = grounding.groundingChunks ?? [];
  const supports = grounding.groundingSupports ?? [];
  const match = supports.find((support) =>
    support.segment?.text?.toLowerCase().includes(email.toLowerCase())
  );
  if (!match) return null;

  for (const index of match.groundingChunkIndices ?? []) {
    const uri = chunks[index]?.web?.uri;
    if (!uri) continue;

    try {
      const source = new URL(uri);
      if (source.protocol === "https:" || source.protocol === "http:") {
        return source.href;
      }
    } catch {
      continue;
    }
  }

  return null;
}

async function findGroundedCandidates(env: Env): Promise<DiscoveredLead[]> {
  const prompt = `Use Google Search to find ${DISCOVERY_LIMIT} real businesses located in Lagos, Nigeria that could plausibly need commercial printing, copier/equipment services, or business web services. Aim to return 5-${DISCOVERY_LIMIT} results. Prioritize offices, schools, hotels, SMEs, and print/equipment buyers.

Only include a business when a public web source explicitly lists its business email address. Do not infer, guess, or generate email addresses. Exclude personal mailbox providers. Return a JSON array only, with each object containing exactly:
{"company_name":"...","category":"...","location":"...","email":"..."}

Include "Lagos" in every location value (for example, "Ikeja, Lagos"). Include no source URL in the JSON; the application will accept an email only when Google's grounding metadata directly cites the text containing that email. Return fewer results rather than uncertain or ungrounded results.`;

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${DISCOVERY_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 8192 },
      }),
      signal: AbortSignal.timeout(25000),
    }
  );

  if (!response.ok) {
    throw new Error(`Gemini lead discovery failed: ${response.status} ${await response.text()}`);
  }

  const data = (await response.json()) as GeminiResponse;
  const candidateResponse = data.candidates?.[0];
  const text = candidateResponse?.content?.parts
    ?.map((part) => part.text ?? "")
    .join("")
    .trim();
  const grounding = candidateResponse?.groundingMetadata;

  if (!text) throw new Error("Gemini returned no lead discovery results");
  if (!grounding?.groundingChunks?.length || !grounding.groundingSupports?.length) {
    throw new Error("Gemini lead discovery response had no Google Search citations");
  }

  const rawCandidates = parseCandidates(text);
  const found: DiscoveredLead[] = [];
  const seenEmails = new Set<string>();
  const seenCompanies = new Set<string>();

  for (const rawCandidate of rawCandidates) {
    if (found.length >= DISCOVERY_LIMIT) break;
    const candidate = normalizeCandidate(rawCandidate);
    if (!candidate) continue;

    const companyKey = candidate.company_name.toLowerCase();
    if (seenEmails.has(candidate.email) || seenCompanies.has(companyKey)) continue;

    const sourceUrl = groundedSourceForEmail(candidate.email, grounding);
    if (!sourceUrl) continue;

    seenEmails.add(candidate.email);
    seenCompanies.add(companyKey);
    found.push({ ...candidate, source_url: sourceUrl });
  }

  return found;
}

async function lookupMx(domain: string): Promise<MxLookupResult> {
  try {
    const response = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`,
      {
        headers: { Accept: "application/dns-json" },
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!response.ok) return { hasMx: null };

    const result = (await response.json()) as {
      Status?: number;
      Answer?: { type?: number }[];
    };
    if (typeof result.Status !== "number") return { hasMx: null };

    return {
      hasMx:
        result.Status === 0 &&
        (result.Answer ?? []).some((answer) => answer.type === 15),
    };
  } catch {
    return { hasMx: null };
  }
}

function quotePostgrestValue(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function existingLead(
  env: Env,
  candidate: DiscoveredLead
): Promise<boolean> {
  const emailFilter = encodeURIComponent(quotePostgrestValue(candidate.email));
  const companyFilter = encodeURIComponent(quotePostgrestValue(candidate.company_name));
  const rows = await supabaseGet<{ email: string | null; company_name: string | null }[]>(
    env,
    `leads?select=email,company_name&or=(email.ilike.${emailFilter},company_name.ilike.${companyFilter})&limit=100`
  );

  const email = candidate.email.toLowerCase();
  const companyName = candidate.company_name.toLowerCase();
  return rows.some(
    (row) =>
      row.email?.toLowerCase() === email ||
      row.company_name?.trim().toLowerCase() === companyName
  );
}

export async function discoverLeadsIfQueueEmpty(
  env: Env
): Promise<LeadDiscoverySummary> {
  const summary: LeadDiscoverySummary = {
    queuedFound: false,
    candidates: 0,
    inserted: 0,
    rejected: 0,
    mxFallbacks: 0,
  };

  if (!has(env.GEMINI_API_KEY) || !has(env.SUPABASE_URL) || !has(env.SUPABASE_SERVICE_KEY)) {
    summary.skipped = "Gemini or Supabase credentials are not configured";
    return summary;
  }

  const queued = await supabaseGet<{ id: string }[]>(
    env,
    "leads?status=eq.new&email=not.is.null&select=id&limit=1"
  );
  if (queued.length > 0) {
    summary.queuedFound = true;
    summary.skipped = "new leads are already queued";
    return summary;
  }

  const candidates = await findGroundedCandidates(env);
  summary.candidates = candidates.length;

  const notAlreadyStored: DiscoveredLead[] = [];
  for (const candidate of candidates) {
    if (await existingLead(env, candidate)) {
      continue;
    }
    notAlreadyStored.push(candidate);
  }

  const verified = await Promise.all(
    notAlreadyStored.map(async (candidate) => {
      const domain = candidate.email.split("@")[1];
      const mx = await lookupMx(domain);
      if (mx.hasMx !== true) summary.mxFallbacks++;
      return candidate;
    })
  );

  if (verified.length > 0) {
    await supabasePost<unknown[]>(
      env,
      "leads",
      verified.map((lead) => ({
        company_name: lead.company_name,
        category: lead.category,
        location: lead.location,
        email: lead.email,
        source_url: lead.source_url,
        status: "new",
      }))
    );
    summary.inserted = verified.length;
  }

  summary.rejected += candidates.length - notAlreadyStored.length;
  return summary;
}
