// api/producer-status.js — public, read-only day log of the blog producer for the Maestro OS
// silent-failure guard (Remi). For each of the last 14 UTC days: new posts published, and
// whether a day without one was a deliberate editorial outcome (editor "skip" = no post today),
// plus existing posts refreshed in place that day (editor "refresh_post" = published refresh).
// No keywords, titles or reasoning are exposed — only the date, a decision code and counts.
import { getServiceClient } from '../lib/supabase.js';

export default async function handler(req, res) {
  try {
    const supabase = getServiceClient();
    const since = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
    const [dec, posts, refreshed] = await Promise.all([
      supabase.from('editor_decisions').select('decision_date, decision_type, created_at').gte('decision_date', since).order('created_at', { ascending: true }),
      supabase.from('blog_posts').select('status, published_at').gte('published_at', since),
      supabase.from('blog_posts').select('status, published_at, updated_at').eq('status', 'published').gte('updated_at', since),
    ]);
    if (dec.error || posts.error || refreshed.error) return res.status(503).json({ ok: false, error: 'status unavailable' });

    const days = new Map();
    const get = (day) => {
      if (!days.has(day)) days.set(day, { day, published: 0, refreshed: 0, held: 0, editor: null, deliberate: false, reason: null });
      return days.get(day);
    };
    for (const p of posts.data || []) {
      if (!p.published_at) continue;
      const d = get(String(p.published_at).slice(0, 10));
      if (p.status === 'published') d.published++;
      else d.held++;
    }
    // A refresh rewrites an older post in place: updated_at moves, published_at does not.
    for (const p of refreshed.data || []) {
      if (!p.updated_at || !p.published_at) continue;
      const day = String(p.updated_at).slice(0, 10);
      if (day === String(p.published_at).slice(0, 10)) continue;
      get(day).refreshed++;
    }
    for (const r of dec.data || []) {
      const d = get(String(r.decision_date));
      if (d.editor === null) d.editor = String(r.decision_type);
    }
    for (const d of days.values()) {
      if (d.published > 0) continue;
      if (d.refreshed > 0) { d.deliberate = true; d.reason = 'published_refresh'; }
      else if (d.editor === 'skip') { d.deliberate = true; d.reason = 'editor_no_post'; }
      else if (d.held > 0) { d.deliberate = true; d.reason = 'held_for_review'; }
    }
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.status(200).json({ ok: true, producer: 'blog-generate', days: Array.from(days.values()).sort((a, b) => b.day.localeCompare(a.day)) });
  } catch (e) {
    return res.status(503).json({ ok: false, error: 'status unavailable' });
  }
}
