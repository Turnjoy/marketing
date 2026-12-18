/**
 * Module 2 — Social Media Manager (optional).
 *
 * Schedule: Mon/Wed/Fri via cron, or GET /trigger/social?secret=...
 *
 * Flow: pick a weighted content pillar -> Gemini writes captions + a
 * text-free image prompt -> Workers AI generates a 1024x1024 JPEG -> row is
 * stored in `social_posts` (image kept as base64 in `image_data`) -> publish
 * to Facebook Page / Instagram Business / LinkedIn if the relevant tokens
 * are configured. Missing tokens log a skip line and never throw.
 *
 * Also handles GET/POST /webhook for Meta comment auto-replies, and serves
 * generated images at GET /images/:id.jpg.
 */

import {
  Env,
  SENDER_COMPANY,
  SENDER_SITE,
  geminiJson,
  geminiText,
  has,
  json,
  supabaseGet,
  supabasePatch,
  supabasePost,
} from "./shared";

const GRAPH_API = "https://graph.facebook.com/v21.0";
const LINKEDIN_API = "https://api.linkedin.com/rest";

interface SocialPost {
  id: string;
  pillar: string;
  topic: string;
  caption_fb: string | null;
  caption_ig: string | null;
  caption_linkedin: string | null;
  whatsapp_status: string | null;
  image_prompt: string | null;
  image_url: string | null;
  image_data: string | null;
  status: string;
  fb_post_id: string | null;
  ig_media_id: string | null;
  linkedin_post_id: string | null;
}

interface GeneratedContent {
  topic: string;
  caption_fb: string;
  caption_ig: string;
  caption_linkedin: string;
  image_prompt: string;
}

/* ------------------------------------------------------------------ */
/* Content generation                                                 */
/* ------------------------------------------------------------------ */

const PILLARS: { name: string; weight: number }[] = [
  { name: "educational", weight: 40 },
  { name: "behind_the_scenes", weight: 30 },
  { name: "engagement", weight: 20 },
  { name: "promo", weight: 10 },
];

function pickPillar(): string {
  const roll = Math.random() * 100;
  let acc = 0;
  for (const p of PILLARS) {
    acc += p.weight;
    if (roll < acc) return p.name;
  }
  return "educational";
}

function buildContentPrompt(pillar: string, recentTopics: string[]): string {
  const avoid =
    recentTopics.length > 0
      ? `\nAvoid repeating or closely paraphrasing these recent topics:\n${recentTopics
          .map((t) => `- ${t}`)
          .join("\n")}`
      : "";

  return `You are the social media manager for ${SENDER_COMPANY} (${SENDER_SITE}), a Lagos, Nigeria company offering:
- Commercial printing (business cards, flyers, banners, packaging)
- Sharp copier repair, sales and maintenance contracts
- Custom web design and digital services

Create ONE social media post for the "${pillar}" content pillar.${avoid}

Return STRICT JSON ONLY (no markdown fences):
{
  "topic": "<short internal label for this post's topic>",
  "caption_fb": "<Facebook caption, friendly and professional, 2-4 sentences, include 2-3 relevant hashtags>",
  "caption_ig": "<Instagram caption, slightly more casual, 3-5 sentences with line breaks, 5-8 hashtags>",
  "caption_linkedin": "<LinkedIn caption, business-professional, 3-5 sentences, 3-5 hashtags>",
  "image_prompt": "<a detailed text-to-image prompt for a clean, professional 1024x1024 marketing graphic. ABSOLUTELY NO text, letters, words, or watermarks in the image — describe only colours, shapes, objects, and composition>"
}

Rules: Lagos/Nigerian business context, warm and credible tone, never claim fake statistics, output must be valid JSON.`;
}

async function generateImageBase64(env: Env, prompt: string): Promise<string | null> {
  if (!env.AI) {
    console.log("[social] skipped image generation: Workers AI binding 'AI' not configured");
    return null;
  }
  try {
    const result = (await env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
      prompt,
      steps: 4,
    })) as { image?: string };
    return result.image ?? null;
  } catch (err) {
    console.error(
      `[social] image generation failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Platform publishing                                                */
/* ------------------------------------------------------------------ */

async function publishFacebook(
  env: Env,
  caption: string,
  imageBase64: string | null
): Promise<string | null> {
  if (!has(env.META_ACCESS_TOKEN) || !has(env.FB_PAGE_ID)) {
    console.log("[social] skipped Facebook: META_ACCESS_TOKEN / FB_PAGE_ID not configured");
    return null;
  }
  try {
    const form = new FormData();
    form.append("message", caption);
    form.append("published", "true");
    if (imageBase64) {
      const bytes = Uint8Array.from(atob(imageBase64), (c) => c.charCodeAt(0));
      form.append("source", new Blob([bytes], { type: "image/jpeg" }), "post.jpg");
    }
    const res = await fetch(`${GRAPH_API}/${env.FB_PAGE_ID}/photos`, {
      method: "POST",
      body: form,
    });
    // access_token can be appended to form instead of query for security;
    // Graph accepts it as a form field.
    if (!res.ok) throw new Error(`FB photos ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as { post_id?: string; id?: string };
    return data.post_id ?? data.id ?? null;
  } catch (err) {
    console.error(`[social] Facebook publish failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function publishInstagram(
  env: Env,
  caption: string,
  imageUrl: string | null
): Promise<string | null> {
  if (!has(env.META_ACCESS_TOKEN) || !has(env.IG_USER_ID)) {
    console.log("[social] skipped Instagram: META_ACCESS_TOKEN / IG_USER_ID not configured");
    return null;
  }
  if (!imageUrl || !has(env.PUBLIC_BASE_URL)) {
    console.log("[social] skipped Instagram: PUBLIC_BASE_URL not configured (IG needs a public image URL)");
    return null;
  }
  try {
    const containerRes = await fetch(`${GRAPH_API}/${env.IG_USER_ID}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image_url: imageUrl,
        caption,
        access_token: env.META_ACCESS_TOKEN,
      }),
    });
    if (!containerRes.ok) {
      throw new Error(`IG container ${containerRes.status}: ${await containerRes.text()}`);
    }
    const container = (await containerRes.json()) as { id: string };

    // Give Meta a moment to fetch/process the image.
    await new Promise((r) => setTimeout(r, 3000));

    const publishRes = await fetch(`${GRAPH_API}/${env.IG_USER_ID}/media_publish`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        creation_id: container.id,
        access_token: env.META_ACCESS_TOKEN,
      }),
    });
    if (!publishRes.ok) {
      throw new Error(`IG publish ${publishRes.status}: ${await publishRes.text()}`);
    }
    const published = (await publishRes.json()) as { id: string };
    return published.id;
  } catch (err) {
    console.error(`[social] Instagram publish failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function publishLinkedIn(
  env: Env,
  caption: string,
  imageBase64: string | null
): Promise<string | null> {
  if (!has(env.LINKEDIN_ACCESS_TOKEN) || !has(env.LINKEDIN_PERSON_URN)) {
    console.log("[social] skipped LinkedIn: LINKEDIN_ACCESS_TOKEN / LINKEDIN_PERSON_URN not configured");
    return null;
  }
  try {
    const headers = {
      Authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
      "X-Restli-Protocol-Version": "2.0.0",
    };

    let mediaUrn: string | null = null;
    if (imageBase64) {
      // Two-step image upload: initialize -> PUT binary.
      const initRes = await fetch(`${LINKEDIN_API}/images?action=initializeUpload`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          initializeUploadRequest: { owner: env.LINKEDIN_PERSON_URN },
        }),
      });
      if (initRes.ok) {
        const init = (await initRes.json()) as {
          value?: { uploadUrl?: string; image?: string };
        };
        if (init.value?.uploadUrl && init.value.image) {
          const bytes = Uint8Array.from(atob(imageBase64), (c) => c.charCodeAt(0));
          const putRes = await fetch(init.value.uploadUrl, {
            method: "PUT",
            headers: { Authorization: `Bearer ${env.LINKEDIN_ACCESS_TOKEN}` },
            body: bytes,
          });
          if (putRes.ok) mediaUrn = init.value.image;
        }
      }
    }

    const postBody: Record<string, unknown> = {
      author: env.LINKEDIN_PERSON_URN,
      commentary: caption,
      visibility: "PUBLIC",
      distribution: {
        feedDistribution: "MAIN_FEED",
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    };
    if (mediaUrn) {
      postBody.content = { media: { id: mediaUrn } };
    }

    const postRes = await fetch(`${LINKEDIN_API}/posts`, {
      method: "POST",
      headers,
      body: JSON.stringify(postBody),
    });
    if (!postRes.ok && postRes.status !== 201) {
      throw new Error(`LinkedIn post ${postRes.status}: ${await postRes.text()}`);
    }
    // LinkedIn returns the new post URN in the x-restli-id header.
    return postRes.headers.get("x-restli-id") ?? "posted";
  } catch (err) {
    console.error(`[social] LinkedIn publish failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Batch runner                                                       */
/* ------------------------------------------------------------------ */

export interface SocialSummary {
  created: boolean;
  topic?: string;
  published: { facebook: boolean; instagram: boolean; linkedin: boolean };
  imageGenerated: boolean;
  error?: string;
}

export async function runSocialBatch(env: Env): Promise<SocialSummary> {
  const summary: SocialSummary = {
    created: false,
    published: { facebook: false, instagram: false, linkedin: false },
    imageGenerated: false,
  };

  if (!has(env.GEMINI_API_KEY)) {
    console.log("[social] skipped: GEMINI_API_KEY not configured");
    return summary;
  }

  // Last 10 topics to avoid repeats.
  const recent = await supabaseGet<Pick<SocialPost, "topic" | "pillar">[]>(
    env,
    `social_posts?select=topic,pillar&order=created_at.desc&limit=10`
  );
  const recentTopics = recent.map((r) => r.topic).filter(Boolean);

  const pillar = pickPillar();
  const content = await geminiJson<GeneratedContent>(
    env,
    buildContentPrompt(pillar, recentTopics)
  );

  const imageBase64 = await generateImageBase64(env, content.image_prompt);
  summary.imageGenerated = imageBase64 !== null;

  // Insert the row first so we have an id for the public image URL.
  const inserted = await supabasePost<SocialPost[]>(
    env,
    `social_posts`,
    [
      {
        pillar,
        topic: content.topic,
        caption_fb: content.caption_fb,
        caption_ig: content.caption_ig,
        caption_linkedin: content.caption_linkedin,
        whatsapp_status: "ready",
        image_prompt: content.image_prompt,
        image_data: imageBase64,
        image_url: null,
        status: "draft",
      },
    ]
  );
  const post = inserted[0];
  if (!post) throw new Error("Failed to insert social_posts row");
  summary.created = true;
  summary.topic = content.topic;

  const publicImageUrl = has(env.PUBLIC_BASE_URL)
    ? `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/images/${post.id}.jpg`
    : null;

  if (publicImageUrl) {
    await supabasePatch(env, `social_posts?id=eq.${post.id}`, {
      image_url: publicImageUrl,
    });
  }

  // Publish per platform — each checks its own secrets and skips gracefully.
  const fbId = await publishFacebook(env, content.caption_fb, imageBase64);
  summary.published.facebook = fbId !== null;

  const igId = await publishInstagram(env, content.caption_ig, publicImageUrl);
  summary.published.instagram = igId !== null;

  const liId = await publishLinkedIn(env, content.caption_linkedin, imageBase64);
  summary.published.linkedin = liId !== null;

  await supabasePatch(env, `social_posts?id=eq.${post.id}`, {
    status: "published",
    fb_post_id: fbId,
    ig_media_id: igId,
    linkedin_post_id: liId,
  });

  return summary;
}

/* ------------------------------------------------------------------ */
/* Image serving: GET /images/:id.jpg                                 */
/* ------------------------------------------------------------------ */

export async function serveImage(env: Env, id: string): Promise<Response> {
  const rows = await supabaseGet<Pick<SocialPost, "image_data">[]>(
    env,
    `social_posts?id=eq.${id}&select=image_data&limit=1`
  );
  const b64 = rows[0]?.image_data;
  if (!b64) return json({ ok: false, error: "Image not found" }, 404);

  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

/* ------------------------------------------------------------------ */
/* Meta webhook: auto-reply to FB feed + IG comments                  */
/* ------------------------------------------------------------------ */

const META_API = "https://graph.facebook.com/v21.0";

export function handleWebhookVerify(url: URL, env: Env): Response {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  const expected = has(env.META_VERIFY_TOKEN) ? env.META_VERIFY_TOKEN : env.TRIGGER_SECRET;

  if (mode === "subscribe" && token === expected && challenge) {
    return new Response(challenge, { status: 200 });
  }
  return json({ ok: false, error: "Verification failed" }, 403);
}

interface WebhookChange {
  field?: string;
  value?: {
    // Facebook feed comment
    item?: string;
    verb?: string;
    message?: string;
    from?: { id?: string; name?: string };
    comment_id?: string;
    // Instagram comment
    id?: string;
    text?: string;
    media?: { id?: string };
    username?: string;
  };
}

function extractComment(
  change: WebhookChange
): { commentId: string; text: string; authorId: string; authorName: string } | null {
  const v = change.value;
  if (!v) return null;

  // Facebook: field=feed, item=comment, verb=add
  if (change.field === "feed" && v.item === "comment" && v.verb === "add" && v.comment_id) {
    return {
      commentId: v.comment_id,
      text: v.message ?? "",
      authorId: v.from?.id ?? "",
      authorName: v.from?.name ?? "someone",
    };
  }

  // Instagram: field=comments
  if (change.field === "comments" && v.id && v.text) {
    return {
      commentId: v.id,
      text: v.text,
      authorId: v.from?.id ?? "",
      authorName: v.username ?? v.from?.name ?? "someone",
    };
  }

  return null;
}

async function draftReply(env: Env, authorName: string, text: string): Promise<string> {
  const prompt = `You are the social media assistant for ${SENDER_COMPANY} (${SENDER_SITE}), a Lagos company offering commercial printing, Sharp copier repair/maintenance, and web design.

A ${authorName} commented on our social post: "${text.slice(0, 500)}"

Write ONE short, friendly public reply (max 2 sentences, under 300 characters). Be helpful, thank them, and if relevant invite them to WhatsApp https://wa.me/${env.WHATSAPP_NUMBER} or the website ${SENDER_SITE}. No hashtags, no emoji spam.`;

  return geminiText(env, prompt);
}

async function replyToFacebookComment(
  env: Env,
  commentId: string,
  message: string
): Promise<void> {
  if (!has(env.META_ACCESS_TOKEN)) return;
  const res = await fetch(`${META_API}/${commentId}/comments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      access_token: env.META_ACCESS_TOKEN,
    }),
  });
  if (!res.ok) {
    throw new Error(`FB comment reply ${res.status}: ${await res.text()}`);
  }
}

async function replyToInstagramComment(
  env: Env,
  commentId: string,
  message: string
): Promise<void> {
  if (!has(env.META_ACCESS_TOKEN)) return;
  const res = await fetch(`${META_API}/${commentId}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      access_token: env.META_ACCESS_TOKEN,
    }),
  });
  if (!res.ok) {
    throw new Error(`IG comment reply ${res.status}: ${await res.text()}`);
  }
}

export async function handleWebhookPost(request: Request, env: Env): Promise<Response> {
  if (!has(env.META_ACCESS_TOKEN)) {
    console.log("[social] webhook skipped: META_ACCESS_TOKEN not configured");
    return json({ ok: true, skipped: "META_ACCESS_TOKEN not configured" });
  }

  let body: { object?: string; entry?: { changes?: WebhookChange[] }[] };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const selfIds = new Set(
    [env.FB_PAGE_ID, env.IG_USER_ID].filter((v): v is string => has(v))
  );

  const replies: string[] = [];
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const comment = extractComment(change);
      if (!comment) continue;
      if (selfIds.has(comment.authorId)) continue; // ignore self-authored
      if (!has(env.GEMINI_API_KEY)) {
        console.log("[social] webhook reply skipped: GEMINI_API_KEY not configured");
        continue;
      }
      try {
        const reply = await draftReply(env, comment.authorName, comment.text);
        if (change.field === "feed") {
          await replyToFacebookComment(env, comment.commentId, reply);
        } else {
          await replyToInstagramComment(env, comment.commentId, reply);
        }
        replies.push(comment.commentId);
      } catch (err) {
        console.error(
          `[social] webhook reply failed for ${comment.commentId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }

  return json({ ok: true, replied: replies.length });
}

