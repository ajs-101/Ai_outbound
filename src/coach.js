import { proposeTips, learningDb } from "./learning.js";

const SUPADATA = "https://api.supadata.ai/v1";
const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
const SEEN_TTL = 400 * 24 * 3600;
const KN_TTL = 400 * 24 * 3600;
const PER_RUN = 3;
const FIRST_RUN = 2;
const TRANSCRIPT_MAX = 60000;
const STORE_TRANSCRIPT_MAX = 20000;

const cfg = (env) => ({
  on: env.COACH_ENABLED !== "false",
  sources: String(env.COACH_YOUTUBE || "@DanielGShow").split(",").map((s) => s.trim()).filter(Boolean),
  everyMs: (Number(env.COACH_CHECK_HOURS) || 6) * 3600e3,
  channel: env.COACH_CHANNEL || env.SLACK_EDITS_CHANNEL || env.SLACK_REPLIES_CHANNEL,
});

const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const decode = (s) => String(s || "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

async function channelId(env, source) {
  if (/^UC[\w-]{22}$/.test(source)) return source;
  const key = `coach:cid:${source.toLowerCase()}`;
  const cached = await env.HANDOFF_KV.get(key);
  if (cached) return cached;
  const handle = source.startsWith("@") ? source : `@${source}`;
  const res = await fetch(`https://www.youtube.com/${encodeURIComponent(handle)}`, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1" },
  });
  const html = await res.text();
  const id = html.match(/"channelId":"(UC[\w-]{22})"/)?.[1] || html.match(/youtube\.com\/channel\/(UC[\w-]{22})/)?.[1] || html.match(/"externalId":"(UC[\w-]{22})"/)?.[1];
  if (!id) throw new Error(`Could not find the channel ID for ${handle} (YouTube ${res.status}). Put the UC... ID in COACH_YOUTUBE instead.`);
  await env.HANDOFF_KV.put(key, id);
  return id;
}

async function readFeed(cid) {
  const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${cid}`);
  if (!res.ok) throw new Error(`YouTube feed ${res.status} for ${cid}`);
  const xml = await res.text();
  const creator = decode(xml.match(/<author>\s*<name>([^<]+)<\/name>/)?.[1] || xml.match(/<title>([^<]+)<\/title>/)?.[1] || "");
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => {
    const e = m[1];
    const vid = e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1];
    const link = e.match(/<link[^>]+href="([^"]+)"/)?.[1] || `https://www.youtube.com/watch?v=${vid}`;
    return { vid, title: decode(e.match(/<title>([^<]*)<\/title>/)?.[1] || ""), published: e.match(/<published>([^<]+)<\/published>/)?.[1] || "", url: link };
  }).filter((x) => x.vid);
  return { creator, entries };
}

export async function runCoach(env, opts = {}) {
  const c = cfg(env);
  const out = { enabled: c.on, queued: [], errors: [] };
  if (!c.on) return out;
  const last = Number(await env.HANDOFF_KV.get("coach:last")) || 0;
  if (!opts.force && Date.now() - last < c.everyMs) return { ...out, skipped: "checked recently" };
  await env.HANDOFF_KV.put("coach:last", String(Date.now()));
  for (const source of c.sources) {
    try {
      const cid = await channelId(env, source);
      const { creator, entries } = await readFeed(cid);
      const first = !(await env.HANDOFF_KV.get(`coach:init:${cid}`));
      let n = 0;
      for (const [i, v] of entries.entries()) {
        if (await env.HANDOFF_KV.get(`coach:seen:${v.vid}`)) continue;
        await env.HANDOFF_KV.put(`coach:seen:${v.vid}`, "1", { expirationTtl: SEEN_TTL });
        if ((first && i >= FIRST_RUN) || n >= PER_RUN) continue;
        await enqueue(env, { url: v.url, title: v.title, creator, published: v.published, origin: "feed" });
        out.queued.push(v.title);
        n++;
      }
      if (first) await env.HANDOFF_KV.put(`coach:init:${cid}`, String(Date.now()));
    } catch (err) {
      out.errors.push(`${source}: ${err.message}`);
    }
  }
  return out;
}

async function enqueue(env, item) {
  if (env.REPLY_QUEUE) await env.REPLY_QUEUE.send({ kind: "coach", item });
  else throw new Error("REPLY_QUEUE binding missing");
}

async function transcript(env, url) {
  if (!env.SUPADATA_API_KEY) throw new Error("SUPADATA_API_KEY is not set (npx wrangler secret put SUPADATA_API_KEY)");
  const isYouTube = /youtube\.com|youtu\.be/i.test(url);
  const qs = new URLSearchParams({ url, text: "true", lang: "en", mode: isYouTube ? "native" : "auto" });
  const headers = { "x-api-key": env.SUPADATA_API_KEY };
  let res = await fetch(`${SUPADATA}/transcript?${qs}`, { headers });
  if (res.status === 206) return { text: "", note: "this video has no captions" };
  if (res.status === 202) {
    const { jobId } = await res.json();
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      res = await fetch(`${SUPADATA}/transcript/${jobId}`, { headers });
      if (!res.ok) throw new Error(`Supadata job ${res.status}`);
      const j = await res.json();
      if (j.status === "completed") return { text: String(j.content || ""), lang: j.lang };
      if (j.status === "failed") throw new Error(`Supadata job failed: ${j.error || "unknown"}`);
    }
    throw new Error("Supadata job took too long");
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    if (res.status === 429) throw new Error("Supadata monthly limit reached (429). Upgrade the plan or wait for next month.");
    throw new Error(`Supadata ${res.status}: ${body}`);
  }
  const j = await res.json();
  const text = Array.isArray(j.content) ? j.content.map((x) => x.text).join(" ") : String(j.content || "");
  return { text, lang: j.lang };
}

const SYSTEM = `You turn a sales creator's video into practical tips for our outbound team.

OUR BUSINESS: we email and LinkedIn message business owners (finance firms, law firms, ecommerce, professional services)
offering podcast guest features and AI search visibility (being named by ChatGPT, Gemini, Perplexity). The AI writes
replies to leads who answered our cold emails, short follow ups when they go quiet, and LinkedIn replies. A person approves
every message.

YOUR JOB
1. relevant = true only if the video teaches something about selling to businesses: cold email, replies, follow ups,
   objection handling, booking calls, LinkedIn outreach, writing messages people answer. Motivation, lifestyle,
   hiring, ads, investing or pure mindset = false.
2. If relevant, write a 2 to 3 line summary and up to 5 tips. Each tip is ONE instruction for how our AI should write
   replies, follow ups or LinkedIn messages, in plain words, max 200 characters. Example:
   "When a lead asks how it works, answer in one line, then ask one question about their goals before offering a call."
3. Only tips that fit our situation. Skip anything about cold call scripts, ads, pricing pages or team management.

NEVER propose a tip that
- uses fake urgency or scarcity, discounts, invented proof, case studies or numbers we can't back up
- quotes prices or guarantees results
- uses emojis, exclamation marks, colons, dashes, bullet points, bold text or P.S. lines
- sends anything without a person approving it
- copies more than 10 words in a row from the video (write the idea in your own words)

Return ONLY JSON:
{"relevant": true|false, "topic": "short topic", "summary": "2 to 3 lines", "tips": [{"rule": "...", "why": "one short line from the video", "channel": "email|followup|linkedin|all"}]}`;

async function analyse(env, item, text) {
  const body = JSON.stringify({
    model: env.CLAUDE_MODEL,
    max_tokens: 1500,
    system: SYSTEM,
    messages: [{ role: "user", content: `Creator: ${item.creator || "unknown"}\nTitle: ${item.title || "unknown"}\nLink: ${item.url}\n\nTRANSCRIPT:\n${text.slice(0, TRANSCRIPT_MAX)}` }],
  });
  let res;
  for (const wait of [0, 3000, 8000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    res = await fetch(CLAUDE_URL, { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body });
    if (res.ok || ![429, 500, 502, 503, 504, 529].includes(res.status)) break;
  }
  if (!res.ok) throw new Error(`Claude ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const t = (data.content || []).filter((x) => x.type === "text").map((x) => x.text).join("").replace(/```(?:json)?/gi, "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a === -1 || b <= a) throw new Error("Claude did not return JSON");
  const o = JSON.parse(t.slice(a, b + 1));
  return {
    relevant: Boolean(o.relevant),
    topic: String(o.topic || "").slice(0, 80),
    summary: String(o.summary || "").slice(0, 600),
    tips: (Array.isArray(o.tips) ? o.tips : []).slice(0, 5).map((x) => ({ rule: String(x.rule || ""), why: String(x.why || ""), channel: String(x.channel || "all") })),
  };
}

const knId = (url) => {
  const yt = url.match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/)?.[1];
  const ig = url.match(/instagram\.com\/(?:reel|p|tv)\/([\w-]+)/)?.[1];
  return yt ? `yt:${yt}` : ig ? `ig:${ig}` : `url:${url.replace(/[^\w]/g, "").slice(-60)}`;
};

async function saveKnowledge(env, k) {
  const db = learningDb(env);
  if (db) {
    try {
      await db.prepare(`INSERT OR REPLACE INTO knowledge (id, url, creator, title, published, relevant, topic, summary, tips_json, transcript, created_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`).bind(k.id, k.url, k.creator, k.title, k.published, k.relevant ? 1 : 0, k.topic, k.summary,
        JSON.stringify(k.tips || []), k.transcript, k.created_at).run();
      return;
    } catch (err) {
      if (!/no such table/i.test(err.message)) throw err;
    }
  }
  await env.HANDOFF_KV.put(`kn:${k.id}`, JSON.stringify(k), { expirationTtl: KN_TTL, metadata: { t: k.title.slice(0, 80), r: k.relevant ? 1 : 0, at: k.created_at } });
}

export async function listKnowledge(env, { q = "", limit = 40, relevantOnly = true } = {}) {
  const db = learningDb(env);
  if (db) {
    try {
      const words = q.toLowerCase().split(/\W+/).filter((w) => w.length > 3).slice(0, 5);
      let sql = `SELECT id, url, creator, title, published, relevant, topic, summary, tips_json, created_at${q ? ", transcript" : ""} FROM knowledge WHERE 1=1`;
      const args = [];
      if (relevantOnly) sql += " AND relevant = 1";
      if (words.length) {
        sql += ` AND (${words.map((_, i) => `(lower(title || ' ' || summary || ' ' || tips_json || ' ' || transcript) LIKE ?${i + 1})`).join(" OR ")})`;
        args.push(...words.map((w) => `%${w}%`));
      }
      sql += ` ORDER BY created_at DESC LIMIT ${Math.min(limit, 100)}`;
      const { results } = await db.prepare(sql).bind(...args).all();
      return results.map((r) => ({ ...r, relevant: Boolean(r.relevant), tips: JSON.parse(r.tips_json || "[]") }));
    } catch (err) {
      if (!/no such table/i.test(err.message)) throw err;
    }
  }
  const list = await env.HANDOFF_KV.list({ prefix: "kn:" });
  const out = [];
  for (const key of list.keys.sort((a, b) => (b.metadata?.at || 0) - (a.metadata?.at || 0)).slice(0, 150)) {
    if (relevantOnly && !key.metadata?.r) continue;
    const v = JSON.parse((await env.HANDOFF_KV.get(key.name)) || "null");
    if (!v) continue;
    const hay = `${v.title} ${v.summary} ${JSON.stringify(v.tips)} ${v.transcript}`.toLowerCase();
    const words = q.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
    if (words.length && !words.some((w) => hay.includes(w))) continue;
    out.push(v);
    if (out.length >= limit) break;
  }
  return out;
}

export async function processCoachItem(env, deps, item) {
  const c = cfg(env);
  const id = knId(item.url);
  const source = { creator: item.creator || (/instagram/i.test(item.url) ? "Instagram reel" : "YouTube"), title: item.title || item.url, url: item.url };
  const tell = (text) => (item.response_url ? deps.ephemeral(item.response_url, text) : Promise.resolve());
  try {
    const t = await transcript(env, item.url);
    if (!t.text.trim()) {
      await tell(`Could not learn from ${item.url}: ${t.note || "no speech found"}.`);
      return { id, skipped: t.note || "empty transcript" };
    }
    const a = await analyse(env, item, t.text);
    await saveKnowledge(env, {
      id, url: item.url, creator: source.creator, title: source.title, published: item.published || "", relevant: a.relevant,
      topic: a.topic, summary: a.summary, tips: a.tips, transcript: t.text.slice(0, STORE_TRANSCRIPT_MAX), created_at: Date.now(),
    });
    if (!a.relevant) {
      await tell(`Checked <${item.url}|${esc(source.title)}>: not about sales or email, so no tips. Saved to the library anyway.`);
      return { id, relevant: false };
    }
    await deps.slackPost(env, c.channel, {
      text: `New tips from ${source.creator}: ${source.title}`,
      unfurl_links: false,
      blocks: [
        { type: "header", text: { type: "plain_text", text: `New tips from ${source.creator}`.slice(0, 150) } },
        deps.section(`*<${item.url}|${esc(source.title)}>*${a.topic ? ` · ${esc(a.topic)}` : ""}\n${esc(a.summary)}`),
        { type: "context", elements: [{ type: "mrkdwn", text: "Approve the tips you want. Approved tips are used in every reply, follow up and LinkedIn draft from the next one on." }] },
      ],
    });
    const r = await proposeTips(env, deps, a.tips, source, c.channel);
    if (r.dropped.length) {
      await deps.slackPost(env, c.channel, { text: `${r.dropped.length} tip${r.dropped.length > 1 ? "s" : ""} dropped`,
        blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: `Dropped automatically:\n${r.dropped.map((d) => `• ${esc(d.rule)} (${esc(d.why)})`).join("\n")}`.slice(0, 2900) }] }] }).catch(() => {});
    }
    return { id, relevant: true, posted: r.posted.length, dropped: r.dropped.length };
  } catch (err) {
    console.error(`Coach item failed (${item.url}): ${err.message}`);
    await tell(`Could not process ${item.url}: ${err.message}`).catch(() => {});
    if (!item.response_url) {
      await deps.slackPost(env, env.SLACK_ESCALATIONS_CHANNEL || c.channel, { text: `Sales coach: could not process ${item.url}. ${err.message}` }).catch(() => {});
    }
    return { id, error: err.message };
  }
}

async function answer(env, question) {
  let rows = await listKnowledge(env, { q: question, limit: 12 });
  if (!rows.length) rows = await listKnowledge(env, { limit: 12 });
  if (!rows.length) return "The library is empty so far. It fills up as new videos come in, or add one with /coach <link>.";
  const ctx = rows.map((r, i) => `[${i + 1}] ${r.creator} · ${r.title} · ${r.url}\nSummary: ${r.summary}\nTips: ${r.tips.map((t) => t.rule).join(" | ")}${r.transcript ? `\nExcerpt: ${String(r.transcript).slice(0, 2500)}` : ""}`).join("\n\n");
  const res = await fetch(CLAUDE_URL, {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: env.QUERY_MODEL || env.CLAUDE_MODEL,
      max_tokens: 700,
      system: "Answer the team's question using ONLY the saved videos below. Short and practical, max 8 lines, Slack formatting. Cite sources as <url|title>. If the videos don't cover it, say so.",
      messages: [{ role: "user", content: `QUESTION: ${question}\n\nSAVED VIDEOS:\n${ctx.slice(0, 60000)}` }],
    }),
  });
  if (!res.ok) throw new Error(`Claude ${res.status}`);
  const data = await res.json();
  return (data.content || []).filter((x) => x.type === "text").map((x) => x.text).join("").trim();
}

const LINK = /(https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be|instagram\.com)\/[^\s>|]+)/i;

export async function handleCoachCommand(env, ctx, deps, form, userId) {
  const text = String(form.get("text") || "").trim();
  const responseUrl = form.get("response_url");
  const link = text.match(LINK)?.[1];
  if (!text || /^help$/i.test(text)) {
    return Response.json({ response_type: "ephemeral", text: "*/coach <YouTube or Instagram link>* learn from that video now\n*/coach <question>* ask the saved videos, e.g. /coach how does Daniel G handle price questions?\n*/coach status* what is being watched" });
  }
  if (/^status$/i.test(text)) {
    const s = await status(env);
    return Response.json({ response_type: "ephemeral", text: `Watching ${s.sources.join(", ")} · last check ${s.last_check || "never"} · ${s.videos} videos in the library (${s.relevant} with tips).` });
  }
  if (link) {
    if (!deps.isApprover(env, userId)) return Response.json({ response_type: "ephemeral", text: "Only approvers can add videos." });
    await enqueue(env, { url: link.replace(/[>)\].,]+$/, ""), title: text.replace(LINK, "").trim().slice(0, 160), origin: "slack", added_by: userId, response_url: responseUrl });
    return Response.json({ response_type: "ephemeral", text: "Got it. I'll read it and post the tips in a minute or two." });
  }
  ctx.waitUntil((async () => {
    let out;
    try { out = await answer(env, text); } catch (err) { out = `Could not answer: ${err.message}`; }
    await fetch(responseUrl, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response_type: "in_channel", text: `*Q:* ${text}\n${out}`.slice(0, 3900) }) });
  })());
  return Response.json({ response_type: "ephemeral", text: "Looking through the saved videos..." });
}

async function status(env) {
  const c = cfg(env);
  const last = Number(await env.HANDOFF_KV.get("coach:last")) || 0;
  const all = await listKnowledge(env, { limit: 100, relevantOnly: false }).catch(() => []);
  return {
    enabled: c.on, sources: c.sources, every_hours: c.everyMs / 3600e3, slack_channel: c.channel,
    last_check: last ? new Date(last).toISOString() : "", videos: all.length, relevant: all.filter((x) => x.relevant).length,
    recent: all.slice(0, 10).map((x) => ({ title: x.title, url: x.url, relevant: x.relevant, tips: (x.tips || []).length })),
    supadata_key: Boolean(env.SUPADATA_API_KEY),
  };
}

export async function handleCoachRoute(env, url, deps) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  try {
    if (url.pathname.endsWith("/run")) return Response.json(await runCoach(env, { force: url.searchParams.get("force") === "1" }));
    if (url.pathname.endsWith("/add")) {
      const link = url.searchParams.get("url") || "";
      if (!/^https?:\/\//.test(link)) return Response.json({ error: "add &url=<YouTube or Instagram link>" }, { status: 400 });
      return Response.json(await processCoachItem(env, deps, { url: link, title: url.searchParams.get("title") || "", origin: "route" }));
    }
    if (url.pathname.endsWith("/library")) {
      const rows = await listKnowledge(env, { q: url.searchParams.get("q") || "", limit: 50, relevantOnly: url.searchParams.get("all") !== "1" });
      return Response.json(rows.map(({ transcript: _t, tips_json: _j, ...r }) => r));
    }
    return Response.json(await status(env));
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}