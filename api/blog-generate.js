// api/blog-generate.js — AI-powered daily blog post generator
// Triggered by Vercel Cron daily at 11:00 UTC, or manually with admin cookie / cron secret.
// Reads today's editor_decisions row to choose what keyword to write — falls back
// to lib/seo-keywords.js pickKeyword if no decision exists or GSC was unavailable.
import { getServiceClient } from '../lib/supabase.js';
import { pickKeyword, slugify } from '../lib/seo-keywords.js';
import { planKeyword } from '../lib/keyword-planner.js';

// A generation can take a minute or more, and a retry doubles that.
export const config = { maxDuration: 300 };

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const CRON_SECRET = process.env.CRON_SECRET || '';
const AUTHORS = ['marcus-chen'];

export default async function handler(req, res) {
  // Auth: cron secret OR admin cookie
  const authHeader = req.headers.authorization || '';
  const isCron = CRON_SECRET && authHeader === `Bearer ${CRON_SECRET}`;
  if (!isCron) {
    const cookieHeader = req.headers.cookie || '';
    const hasAdmin = /(?:^|;\s*)admin_session=authenticated(?:;|$)/.test(cookieHeader);
    if (!hasAdmin) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
  }

  if (!ANTHROPIC_API_KEY) {
    return res.status(500).json({ ok: false, error: 'ANTHROPIC_API_KEY not set' });
  }

  try {
    const supabase = getServiceClient();

    const { data: existing } = await supabase.from('blog_posts').select('slug, target_keyword');
    const existingSlugs = (existing || []).map((p) => p.slug);
    const usedKeywords = (existing || []).map((p) => p.target_keyword).filter(Boolean);

    // ---------- Editor Agent integration ----------
    const today = new Date().toISOString().slice(0, 10);
    const { data: editorDecision } = await supabase
      .from('editor_decisions')
      .select('*')
      .eq('decision_date', today)
      .is('consumed_at', null)
      .maybeSingle();

    // A deliberate editorial "no post today" (decision_type 'skip', written by an editor or
    // agent) is honoured and logged, so the Maestro OS silent-failure guard reads it as a
    // decision (via /api/producer-status), never as a generator that ran and produced nothing.
    if (editorDecision && editorDecision.decision_type === 'skip') {
      await supabase
        .from('editor_decisions')
        .update({ consumed_at: new Date().toISOString() })
        .eq('id', editorDecision.id);
      console.log('[blog-generate] Editor decided: no post today — skipping');
      return res.status(200).json({ ok: true, action: 'skipped_by_editor', decision_id: editorDecision.id });
    }

    let keyword = null;
    let category = 'Budget';
    let decisionSource = 'fallback';

    if (editorDecision && editorDecision.target_keyword) {
      keyword = editorDecision.target_keyword;
      decisionSource = 'editor';
      const picked = editorDecision.gsc_data_snapshot?.picked;
      if (picked && picked.category) {
        category = picked.category;
      } else if (editorDecision.gsc_data_snapshot?.query) {
        const q = String(editorDecision.gsc_data_snapshot.query).toLowerCase();
        if (q.includes('vs') || q.includes('compared') || q.includes('which is better')) category = 'AppComparison';
        else if (q.includes('currency') || q.includes('exchange') || q.includes('foreign transaction')) category = 'Currency';
        else if (q.includes('multi') || q.includes('countries') || q.includes('legs')) category = 'MultiLeg';
        else if (q.includes('cost') || q.includes('how much')) category = 'CostBreakdown';
        else if (q.includes('card') || q.includes('atm') || q.includes('cash') || q.includes('insurance')) category = 'Logistics';
        else category = 'Budget';
      }
      console.log(`[blog-generate] Using editor decision (${editorDecision.decision_type}): ${keyword}`);
    } else {
      let kw = pickKeyword(existingSlugs, usedKeywords);
      decisionSource = 'bank';
      if (!kw) {
        // Bank used up: ask the planner rather than stop publishing.
        kw = await planKeyword({ apiKey: ANTHROPIC_API_KEY, usedKeywords, usedSlugs: existingSlugs, slugify });
        decisionSource = 'planner';
      }
      if (!kw) {
        return res.status(400).json({ ok: false, error: 'All keywords used and the planner proposed nothing new — add more to lib/seo-keywords.js' });
      }
      keyword = kw.keyword;
      category = kw.category;
      console.log(`[blog-generate] Using ${decisionSource} keyword: ${keyword}`);
    }

    // Mark decision consumed
    if (editorDecision) {
      await supabase
        .from('editor_decisions')
        .update({ consumed_at: new Date().toISOString() })
        .eq('id', editorDecision.id);
    }

    // Editor decided to REFRESH an existing post (decision_type 'refresh_post'): rewrite that
    // post in place — same slug and URL, same published_at, new body and updated_at — instead
    // of writing a new post that collides with the existing slug (code_queue #254).
    const refreshSlug =
      editorDecision && editorDecision.decision_type === 'refresh_post' && editorDecision.target_post_slug
        ? String(editorDecision.target_post_slug)
        : null;
    if (refreshSlug && existingSlugs.includes(refreshSlug)) {
      return await refreshExistingPost({ supabase, res, slug: refreshSlug, keyword, decisionSource });
    }
    if (refreshSlug) {
      console.log(`[blog-generate] refresh target "${refreshSlug}" not found — writing a new post instead`);
    }

    const author = AUTHORS[Math.floor(Math.random() * AUTHORS.length)];

    const prompt = `You are Marcus Chen, Travel Finance Editor at MyTripMoney.com — the travel expense tracker that handles multi-leg journeys, 100+ currencies, and real-world travel chaos. Your readers are travelers who care about getting the most out of their trip budget without obsessing over every dollar. Write a blog post optimized for the following long-tail keyword.

TARGET KEYWORD: "${keyword}"
CATEGORY: ${category}

Respond ONLY with valid JSON. No markdown fences, no preamble. Structure:
{
  "title": "SEO-optimized title (include the keyword naturally, 55-65 chars)",
  "slug": "url-friendly-slug-max-60-chars",
  "excerpt": "Compelling meta description / excerpt (150-160 chars)",
  "meta_title": "SEO title tag (include keyword, 55-65 chars)",
  "meta_desc": "Meta description for search engines (150-160 chars)",
  "tags": ["tag1", "tag2", "tag3", "tag4"],
  "body_html": "<p>Full article HTML...</p>"
}

ARTICLE REQUIREMENTS:
- 1200-1800 words
- Semantic HTML: <h2>, <h3>, <p>, <ul>, <li>, <strong>, <em>
- 3-5 <h2> sections with descriptive subheadings
- Include the target keyword 3-5 times naturally
- Include real-world budget numbers, currency considerations, and concrete examples
- Every post must include at least ONE section discussing how to track expenses across multiple currencies / multiple legs / multiple cards — this is MyTripMoney's wedge
- End with a clear CTA: <p><strong>Stop guessing what you're spending abroad.</strong> MyTripMoney tracks every dollar across every currency and every leg of your trip — automatically. <a href="https://www.mytripmoney.com/auth">Start free →</a></p>
- Tone: conversational, authoritative, friend-who-travels-a-lot — never preachy about money
- Add internal link to /pricing at least once where natural
- Use 2026 when referencing the current year
- DO NOT use the word "tapestry" or "nestled" or "embark"
- DO NOT mention TropicAtlas or any other Maestro property
- DO NOT include images or image tags`;

    const gen = await generatePost(prompt);
    if (!gen.ok) {
      console.error('[blog-generate] generation failed:', JSON.stringify(gen.attempts));
      return res.status(500).json({ ok: false, error: gen.error, attempts: gen.attempts });
    }
    const parsed = gen.post;

    if (!parsed.title || !parsed.slug || !parsed.body_html) {
      return res.status(500).json({ ok: false, error: 'AI response missing required fields' });
    }

    const slug = parsed.slug.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 80);

    if (existingSlugs.includes(slug)) {
      return res.status(400).json({ ok: false, error: `Slug "${slug}" already exists` });
    }

    const { error: insertError } = await supabase.from('blog_posts').insert({
      slug,
      title: parsed.title,
      excerpt: parsed.excerpt || '',
      body_html: parsed.body_html,
      category,
      author: 'MyTripMoney',
      author_slug: author,
      meta_title: parsed.meta_title || parsed.title,
      meta_desc: parsed.meta_desc || parsed.excerpt || '',
      tags: parsed.tags || [],
      target_keyword: keyword,
      status: 'published',
      published_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    if (insertError) {
      console.error('Supabase insert error:', insertError);
      return res.status(500).json({ ok: false, error: 'Failed to save post' });
    }

    try {
      await supabase.from('activity_feed').insert({
        type: 'blog',
        message: `New blog post published: "${parsed.title}"`,
      });
    } catch {}

    return res.status(200).json({
      ok: true,
      slug,
      title: parsed.title,
      keyword,
      author,
      decision_source: decisionSource,
      url: `https://www.mytripmoney.com/blog/${slug}`,
    });
  } catch (e) {
    console.error('Blog generate error:', e);
    return res.status(500).json({ ok: false, error: `Server error: ${e?.message || String(e)}` });
  }
}

// ---------------------------------------------------------------------------
// Refresh path: rewrite an existing post in place (slug, URL and published_at unchanged).
// ---------------------------------------------------------------------------

async function refreshExistingPost({ supabase, res, slug, keyword, decisionSource }) {
  const { data: post, error: readError } = await supabase
    .from('blog_posts')
    .select('slug, title, excerpt, body_html, category, target_keyword')
    .eq('slug', slug)
    .maybeSingle();
  if (readError || !post) {
    console.error('[blog-generate] refresh read failed:', readError);
    return res.status(500).json({ ok: false, action: 'refresh_failed', slug, error: 'Could not read the post to refresh' });
  }

  const targetKeyword = keyword || post.target_keyword || post.title;
  const prompt = `You are Marcus Chen, Travel Finance Editor at MyTripMoney.com — the travel expense tracker that handles multi-leg journeys, 100+ currencies, and real-world travel chaos. Search data shows the existing post below ranks just outside the top 10 for its keyword. REFRESH it so it deserves to rank higher: update facts and numbers for 2026, tighten the structure, answer the searcher's question sooner, and keep what already works.

TARGET KEYWORD: "${targetKeyword}"
CATEGORY: ${post.category || 'Budget'}

EXISTING TITLE: ${post.title}
EXISTING BODY HTML:
${post.body_html}

Respond ONLY with valid JSON. No markdown fences, no preamble. Structure:
{
  "title": "SEO-optimized title (include the keyword naturally, 55-65 chars)",
  "slug": "${slug}",
  "excerpt": "Compelling meta description / excerpt (150-160 chars)",
  "meta_title": "SEO title tag (include keyword, 55-65 chars)",
  "meta_desc": "Meta description for search engines (150-160 chars)",
  "tags": ["tag1", "tag2", "tag3", "tag4"],
  "body_html": "<p>Full refreshed article HTML...</p>"
}

ARTICLE REQUIREMENTS:
- 1200-1800 words
- Semantic HTML: <h2>, <h3>, <p>, <ul>, <li>, <strong>, <em>
- 3-5 <h2> sections with descriptive subheadings
- Include the target keyword 3-5 times naturally
- Keep at least ONE section on tracking expenses across multiple currencies / multiple legs / multiple cards
- Keep every existing link that points to mytripmoney.com, and end with the same CTA: <p><strong>Stop guessing what you're spending abroad.</strong> MyTripMoney tracks every dollar across every currency and every leg of your trip — automatically. <a href="https://www.mytripmoney.com/auth">Start free →</a></p>
- Tone: conversational, authoritative, friend-who-travels-a-lot — never preachy about money
- Use 2026 when referencing the current year
- DO NOT use the word "tapestry" or "nestled" or "embark"
- DO NOT mention TropicAtlas or any other Maestro property
- DO NOT include images or image tags`;

  const gen = await generatePost(prompt);
  if (!gen.ok) {
    console.error('[blog-generate] refresh generation failed:', JSON.stringify(gen.attempts));
    return res.status(500).json({ ok: false, action: 'refresh_failed', slug, error: gen.error, attempts: gen.attempts });
  }
  const parsed = gen.post;
  if (!parsed.title || !parsed.body_html) {
    return res.status(500).json({ ok: false, action: 'refresh_failed', slug, error: 'AI response missing required fields' });
  }

  // slug and published_at are deliberately not written: the URL never changes.
  const { error: updateError } = await supabase
    .from('blog_posts')
    .update({
      title: parsed.title,
      excerpt: parsed.excerpt || post.excerpt || '',
      body_html: parsed.body_html,
      meta_title: parsed.meta_title || parsed.title,
      meta_desc: parsed.meta_desc || parsed.excerpt || post.excerpt || '',
      tags: parsed.tags || [],
      updated_at: new Date().toISOString(),
    })
    .eq('slug', slug);
  if (updateError) {
    console.error('Supabase refresh update error:', updateError);
    return res.status(500).json({ ok: false, action: 'refresh_failed', slug, error: 'Failed to save refreshed post' });
  }

  try {
    await supabase.from('activity_feed').insert({
      type: 'blog',
      message: `Blog post refreshed: "${parsed.title}"`,
    });
  } catch (e) {
    console.warn('[blog-generate] activity_feed insert failed:', e?.message || e);
  }

  return res.status(200).json({
    ok: true,
    action: 'refreshed',
    slug,
    title: parsed.title,
    keyword: targetKeyword,
    decision_source: decisionSource,
    url: `https://www.mytripmoney.com/blog/${slug}`,
  });
}

// ---------------------------------------------------------------------------
// AI generation: schema-constrained JSON, truncation-aware, retried.
// ---------------------------------------------------------------------------

const POST_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    slug: { type: 'string' },
    excerpt: { type: 'string' },
    meta_title: { type: 'string' },
    meta_desc: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    body_html: { type: 'string' },
  },
  required: ['title', 'slug', 'excerpt', 'meta_title', 'meta_desc', 'tags', 'body_html'],
  additionalProperties: false,
};

// A 1800-word post is ~15k chars of HTML, ~4k tokens before the JSON wrapper
// and escaping. 4096 truncated the longest ones mid-string. 16k leaves room;
// a truncated attempt retries with 32k.
const MAX_TOKENS = [16000, 32000, 32000];
const MAX_ATTEMPTS = MAX_TOKENS.length;
// Don't start an attempt that can't finish inside maxDuration (300s).
const ATTEMPT_DEADLINE_MS = 170_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Strip fences/preamble and parse the outermost {...}. Throws on failure. */
export function parsePostJson(text) {
  const clean = String(text || '').replace(/```(?:json)?/gi, '').trim();
  try {
    return JSON.parse(clean);
  } catch (first) {
    const a = clean.indexOf('{');
    const b = clean.lastIndexOf('}');
    if (a !== -1 && b > a) return JSON.parse(clean.slice(a, b + 1));
    throw first;
  }
}

async function generatePost(prompt) {
  const started = Date.now();
  const attempts = [];

  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    if (i > 0 && Date.now() - started > ATTEMPT_DEADLINE_MS) {
      attempts.push({ attempt: i + 1, skipped: 'time budget spent' });
      break;
    }
    const maxTokens = MAX_TOKENS[i];
    const log = { attempt: i + 1, max_tokens: maxTokens };
    attempts.push(log);

    let response;
    try {
      response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-5-5',
          thinking: { type: 'between_tools' },
          max_tokens: maxTokens,
          output_config: { format: { type: 'json_schema', schema: POST_SCHEMA } },
          messages: [{ role: 'user', content: prompt }],
        }),
      });
    } catch (e) {
      log.error = `network: ${e?.message || e}`;
      await sleep(2000 * (i + 1));
      continue;
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      log.status = response.status;
      log.error = errText.slice(0, 300);
      // 408/409/429/5xx/529 are worth another try; other 4xx are our request.
      if ([408, 409, 429].includes(response.status) || response.status >= 500) {
        const ra = Number(response.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 20000) : 3000 * (i + 1));
        continue;
      }
      return { ok: false, error: `AI generation failed: ${response.status} ${log.error.slice(0, 200)}`, attempts };
    }

    const data = await response.json();
    log.stop_reason = data.stop_reason;
    log.output_tokens = data.usage?.output_tokens;

    if (data.stop_reason === 'refusal') {
      return { ok: false, error: 'AI declined to write this post (refusal)', attempts };
    }
    if (data.stop_reason === 'max_tokens') {
      log.error = 'truncated at max_tokens';
      continue;
    }

    const text = (data.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    log.text_length = text.length;

    let post;
    try {
      post = parsePostJson(text);
    } catch (e) {
      log.error = `invalid JSON: ${e.message}`;
      log.preview = text.slice(0, 200);
      continue;
    }
    if (!post?.title || !post?.slug || !post?.body_html) {
      log.error = 'missing required fields';
      continue;
    }
    return { ok: true, post, attempts };
  }

  const last = attempts[attempts.length - 1] || {};
  return { ok: false, error: `AI returned no usable post after ${attempts.length} attempt(s): ${last.error || last.skipped || 'unknown'}`, attempts };
}
