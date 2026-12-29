import { greetingLine, applyGreeting, humanIssues } from "./greeting.js";
const INSTANTLY = "https://api.instantly.ai/api/v2";
const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
const SEQ_TTL = 45 * 24 * 3600;
const LOG_TTL = 60 * 24 * 3600;
const NEVER_FOLLOW = /^(NOT_INTERESTED|UNSUBSCRIBE|OOO|WRONG_PERSON|BOOKED)$/i;
const BATCH_MAX = 30;
const TICK_MAX = 8;
const REMIND_MS = 24 * 3600e3;
const EXPIRE_MS = 48 * 3600e3;
const DISCOVER_MAX_NEW = 20;

const BLOCKED_INTEREST = new Set([-1, -2, -3, -4, 0, 2, 3, 4]);

const cfg = (env) => {
  const gaps = String(env.FOLLOWUP_GAPS_HOURS || "24,48").split(",").map((x) => Number(x.trim())).filter((x) => x > 0);
  const gapsMs = (gaps.length ? gaps : [24, 48]).map((h) => h * 3600e3);
  return {
    on: env.FOLLOWUP_ENABLED !== "false",
    steps: Math.min(Math.max(Number(env.FOLLOWUP_STEPS) || gapsMs.length, 1), 6),
    gapsMs,
    skipWeekends: env.FOLLOWUP_SKIP_WEEKENDS !== "false",
    channel: env.FOLLOWUP_CHANNEL || env.SLACK_REPLIES_CHANNEL,
    interest: new Set(String(env.FOLLOWUP_INTEREST || "1,51").split(",").map((x) => Number(x.trim())).filter((x) => !Number.isNaN(x))),
    unlabeled: env.FOLLOWUP_INCLUDE_UNLABELED !== "false",
    lookbackMs: (Number(env.FOLLOWUP_LOOKBACK_DAYS) || 14) * 86400e3,
  };
};

const gapAfter = (c, done) => c.gapsMs[Math.min(Math.max(done, 0), c.gapsMs.length - 1)];
const hours = (ms) => Math.round(ms / 3600e3);

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const seqKey = (email) => `fuseq:${String(email || "").toLowerCase()}`;

async function loadSeq(env, email) {
  const v = await env.HANDOFF_KV.get(seqKey(email));
  return v ? JSON.parse(v) : null;
}
async function saveSeq(env, seq) {
  seq.updated_at = Date.now();
  const meta = { s: seq.status, d: seq.due_at || 0, p: seq.pending_since || 0, n: seq.step || 0, r: seq.reminded ? 1 : 0,
    c: String(seq.campaign_name || "").slice(0, 60), x: String(seq.stop_reason || "").slice(0, 80), k: seq.last_check || 0,
    a: String(seq.eaccount || "").toLowerCase().slice(0, 80) };
  await env.HANDOFF_KV.put(seqKey(seq.lead_email), JSON.stringify(seq), { metadata: meta, expirationTtl: SEQ_TTL });
}
async function logFu(env, event, seq, extra = {}) {
  try {
    const now = Date.now();
    await env.HANDOFF_KV.put(`fulog:${day(now)}:${now}:${Math.random().toString(36).slice(2, 7)}`, "1",
      { metadata: { e: event, n: seq.step || 0, c: String(seq.campaign_name || "").slice(0, 60), ...extra }, expirationTtl: LOG_TTL });
  } catch (err) {
    console.warn(`Follow-up log failed: ${err.message}`);
  }
}

export async function activeAccounts(env, fresh = false) {
  if (!fresh) {
    try { const v = await env.HANDOFF_KV.get("fu:active"); if (v) { const o = JSON.parse(v); return { ...o, set: new Set(o.list) }; } } catch {  }
  }
  const headers = { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` };
  const pages = async (path) => {
    const all = [];
    let after = "";
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${INSTANTLY}${path}${path.includes("?") ? "&" : "?"}limit=100${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`, { headers });
      if (!r.ok) throw new Error(`Instantly ${path} ${r.status}`);
      const j = await r.json();
      const items = j.items || [];
      all.push(...items);
      if (!items.length || !j.next_starting_after || items.length < 100) break;
      after = j.next_starting_after;
    }
    return all;
  };
  try {
    const [accounts, campaigns] = await Promise.all([pages("/accounts"), pages("/campaigns")]);
    const okAccounts = new Set(accounts.filter((a) => a.status === 1).map((a) => String(a.email).toLowerCase()));
    const running = campaigns.filter((c) => c.status === 1);
    const inRunning = new Set(running.flatMap((c) => (c.email_list || []).map((e) => String(e).toLowerCase())));
    let list = [...okAccounts].filter((e) => !inRunning.size || inRunning.has(e));
    for (const e of String(env.FOLLOWUP_EXTRA_ACCOUNTS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)) if (!list.includes(e)) list.push(e);
    const exclude = new Set(String(env.FOLLOWUP_EXCLUDE_ACCOUNTS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean));
    list = list.filter((e) => !exclude.has(e)).sort();
    const out = {
      list,
      campaigns: Object.fromEntries(campaigns.map((c) => [c.id, c.name])),
      running: running.map((c) => c.name),
      at: Date.now(),
    };
    await env.HANDOFF_KV.put("fu:active", JSON.stringify(out), { expirationTtl: 3600 }).catch(() => {});
    return { ...out, set: new Set(list) };
  } catch (err) {
    console.warn(`Active accounts lookup failed: ${err.message}`);
    return null;
  }
}
const isActive = (act, email) => !act || !email || act.set.has(String(email).toLowerCase());

const brandKeyOf = (rec) => rec.brand_key || (/AI Search Engineers/i.test(rec.brand || "") ? "asie" : "tpx");

export async function startSequence(env, deps, rec, lastOurAt, how) {
  try {
    const c = cfg(env);
    if (!c.on || !rec?.lead_email || rec.kind === "linkedin" || rec.kind === "followup") return null;
    if (NEVER_FOLLOW.test(String(rec.intent || ""))) return null;
    const act = await activeAccounts(env);
    if (!isActive(act, rec.eaccount)) {
      console.log(`Follow-ups skipped for ${rec.lead_email}: ${rec.eaccount} is not an active sending account`);
      return null;
    }
    const at = Number(lastOurAt) || Date.now();
    const seq = {
      lead_email: String(rec.lead_email).toLowerCase(),
      lead_name: rec.lead_name || rec.lead_email,
      eaccount: rec.eaccount,
      reply_uuid: rec.email_id,
      subject: rec.subject || "Re:",
      campaign_name: rec.campaign_name || "",
      campaign_id: rec.campaign_id || "",
      brand_key: brandKeyOf(rec),
      lead_last_at: rec.created_at || at,
      lead_last_text: String(rec.latest || "").slice(0, 1500),
      unibox_url: rec.unibox_url || "",
      thread_channel: rec.channel || "",
      thread_ts: rec.thread_ts || rec.ts || "",
      status: "active",
      step: 0,
      last_our_at: at,
      due_at: at + gapAfter(c, 0),
      awaiting_answer: Boolean(rec.awaiting_answer),
      pending: null,
      pending_since: 0,
      started_by: how || "sent",
      started_at: Date.now(),
      history: [],
    };
    const old = await loadSeq(env, seq.lead_email);
    if (old?.pending) await closeCard(env, deps, old.pending, "Closed: a new reply to this lead restarted the follow-ups.").catch(() => {});
    await saveSeq(env, seq);
    await logFu(env, "started", seq, { h: how || "sent" });
    return seq;
  } catch (err) {
    console.warn(`Follow-up start failed for ${rec?.lead_email}: ${err.message}`);
    return null;
  }
}

export async function stopOnLeadReply(env, deps, leadEmail) {
  return stopSequenceFor(env, deps, leadEmail, "lead replied", (seq) => `Not needed: ${deps.esc(seq.lead_name)} replied. Their reply has its own card.`);
}

export async function stopSequenceFor(env, deps, leadEmail, reason, cardLine) {
  try {
    const seq = await loadSeq(env, leadEmail);
    if (!seq || seq.status !== "active") return null;
    if (seq.step > 0) await logFu(env, reason === "call booked" ? "booked" : "reply", seq);
    seq.status = "stopped";
    seq.stop_reason = reason;
    const pending = seq.pending;
    seq.pending = null;
    seq.pending_since = 0;
    await saveSeq(env, seq);
    if (pending) await closeCard(env, deps, pending, typeof cardLine === "function" ? cardLine(seq) : cardLine).catch(() => {});
    return seq.step;
  } catch (err) {
    console.warn(`Follow-up stop failed for ${leadEmail}: ${err.message}`);
    return null;
  }
}

export async function sequenceInfo(env, leadEmail) {
  const seq = await loadSeq(env, leadEmail).catch(() => null);
  return seq ? { status: seq.status, step: seq.step, campaign: seq.campaign_name, stop_reason: seq.stop_reason || "" } : null;
}

const stripHtml = (h) => String(h || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div)>/gi, "\n").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
const when = (e) => Date.parse(e.timestamp_email || e.timestamp_created || "") || 0;

async function threadState(env, seq) {
  const headers = { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` };
  if (!seq.thread_id) {
    const r1 = await fetch(`${INSTANTLY}/emails/${seq.reply_uuid}`, { headers });
    if (r1.ok) seq.thread_id = (await r1.json()).thread_id || "";
  }
  const qs = seq.thread_id
    ? new URLSearchParams({ search: `thread:${seq.thread_id}`, limit: "50", sort_order: "desc" })
    : new URLSearchParams({ lead: seq.lead_email, limit: "50", sort_order: "desc" });
  const r2 = await fetch(`${INSTANTLY}/emails?${qs}`, { headers });
  if (!r2.ok) throw new Error(`Instantly list emails ${r2.status}`);
  const items = ((await r2.json()).items || []).filter((e) => !seq.thread_id || e.thread_id === seq.thread_id);
  const leadAfter = items.filter((e) => e.ue_type === 2 && !e.is_auto_reply && when(e) > seq.last_our_at).sort((a, b) => when(a) - when(b));

  const oursAfter = items.filter((e) => (e.ue_type === 3 || e.ue_type === 4) && when(e) > seq.last_our_at + 120e3).sort((a, b) => when(a) - when(b));
  const messages = items.slice().sort((a, b) => when(a) - when(b)).slice(-10).map((e) => ({
    from_us: e.ue_type !== 2,
    at: when(e),
    text: stripHtml(e.body?.text || e.body?.html || e.content_preview || "").slice(0, 1200),
  })).filter((m) => m.text);
  return { leadAfter: leadAfter[0] || null, oursAfter: oursAfter[0] || null, messages };
}

const PURPOSE = {
  1: "A quick, friendly nudge tied to the last thing they said or asked. One easy question they can answer in a few words. No new pitch.",
  2: "The last light touch. Give one small new reason to reply (a likely pain point from LEAD RESEARCH, or something already in the thread) and one easy yes or no question. Leave the door open, no pressure.",
  3: "A different angle from earlier messages: what happens when their clients ask ChatGPT or Perplexity for someone like them. One curious question.",
  4: "Polite close out. Say you'll leave it here for now and the door stays open. No pressure, no guilt.",
};
const ANSWER_FIRST = "Their last message was never answered. Start by answering it in one plain line (if they asked about price, say it depends on what they need and offer to walk them through it), then the easy question.";

function followupPrompt(n, max, daysQuiet, awaiting) {
  return `

FOLLOW-UP ${n} OF ${max} (this overrides the reply rules above where they differ)
${awaiting && n === 1 ? "The lead wrote to us and has been waiting" : "The lead has not answered our last message"} for ${daysQuiet} day${daysQuiet === 1 ? "" : "s"}. Write follow-up ${n}.
Purpose of this step: ${awaiting && n === 1 ? `${ANSWER_FIRST} ` : ""}${PURPOSE[n] || PURPOSE[Math.min(n, 4)]}
Length and tone:
- 2 or 3 short lines, under 45 words in total, then the sender's first name on its own line. Shorter than our last message.
- Sound like a real person sending a quick note. Plain everyday words a busy owner gets in one glance. Catchy, warm, natural.
- The last line before the name is a question.
- It goes in the same email thread, so never re introduce yourself or the company.
- Never repeat a line, angle or question from our earlier messages (they are in the thread below).
STRICT formatting (a draft that breaks these is rejected):
- No colons anywhere in the text.
- No dashes of any kind. No hyphen, en dash or em dash, not even in words. Write "follow up", "one time", "no pressure".
- No emojis. No quotation marks of any kind. No exclamation marks. No bullet points.
- No corporate jargon. Never use words like leverage, synergy, solutions, touch base, circle back, reach out, value proposition, ROI, streamline, robust, game changer, cutting edge, best in class, at your earliest convenience.
- Never write "just checking in", "bumping this", "following up on my last email" or "did you see my email".
- Only add the booking link if they showed interest earlier in the thread. Paste the link as is.
- action is DRAFT, unless the thread shows we should not follow up (they said no, asked us to stop, already booked, or are clearly busy until a later date): then NO_REPLY with the reason in note_for_human.
- "podcasts" is always [].`;
}

export function cleanStyle(text) {
  const keep = [];
  let t = String(text || "").replace(/(https?:\/\/[^\s<>]+|www\.[^\s<>]+|[\w.+-]+@[\w-]+\.[\w.-]+)/g, (m) => {
    const trail = m.match(/[.,;!?)]+$/)?.[0] || "";
    keep.push(trail ? m.slice(0, -trail.length) : m);
    return `\u0000${keep.length - 1}\u0000${trail}`;
  });
  t = t.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE0F\u200D]/gu, "");
  t = t.replace(/(\p{L})[’‘](\p{L})/gu, "$1'$2");
  t = t.replace(/["“”„«»‘’`]/g, "").replace(/(^|[^\p{L}])'|'(?=[^\p{L}]|$)/gu, "$1");
  t = t.replace(/^\s*[-–—•*]\s+/gm, "");
  t = t.replace(/\s+[—–-]+\s+/g, ", ").replace(/[—–]/g, ", ");
  t = t.replace(/(\w)-(?=\w)/g, "$1 ");
  t = t.replace(/\bP\.?\s?S\.?\s*:\s*/g, "PS ");
  t = t.replace(/(\d):(\d)/g, "$1.$2").replace(/\s*:\s*(?=\n|$)/g, ".").replace(/\s*:\s*/g, ", ");
  t = t.replace(/!/g, ".");
  t = t.replace(/ ,/g, ",").replace(/,\s*,/g, ",").replace(/,\s*([.?])/g, "$1").replace(/[ \t]{2,}/g, " ")
    .replace(/^,\s*/gm, "").replace(/\.{2,}/g, ".").replace(/[ \t]+$/gm, "");
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)]).trim();
}

export function styleIssues(text) {
  const t = String(text || "").replace(/https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w-]+\.[\w.-]+/g, "");
  const w = [];
  if (t.includes(":")) w.push("has a colon");
  if (/[-–—]/.test(t)) w.push("has a dash");
  if (/["“”‘’]/.test(t) || /(^|\s)'|'(\s|$)/.test(t)) w.push("has quote marks");
  if (/\p{Extended_Pictographic}/u.test(t)) w.push("has an emoji");
  const words = (t.match(/\b\w+\b/g) || []).length;
  if (words > 60) w.push(`${words} words, keep it under 45`);
  return w;
}

const fuGreet = (env) => (env.FOLLOWUP_GREETING === "true"
  ? { greet: true, why: "a follow up on a new day" }
  : { greet: false, why: "ongoing conversation, this is a follow up in the same thread" });

async function draftFollowup(env, deps, seq, n, thread) {
  const brand = deps.brandByKey(seq.brand_key);
  const calendly = deps.calendlyFor(env, { campaign_id: seq.campaign_id, campaign_name: seq.campaign_name });
  const daysQuiet = Math.max(1, Math.round((Date.now() - seq.last_our_at) / 86400e3));
  let research = null;
  try { const v = await env.HANDOFF_KV.get(`research2:${seq.lead_email}`); research = v ? JSON.parse(v) : null; } catch {  }
  const transcript = thread.messages.length
    ? thread.messages.map((m) => `${m.from_us ? "US" : "LEAD"} (${new Date(m.at).toISOString().slice(0, 10)}): ${m.text}`).join("\n\n")
    : `LEAD: ${seq.lead_last_text}`;
  const user = `Write follow-up ${n} for this lead.

Sender first name (sign off with this, lowercase): ${deps.senderFirstName(seq.eaccount)}
Lead: ${seq.lead_name} <${seq.lead_email}>
Campaign: ${seq.campaign_name}
Earlier follow-ups we sent: ${seq.history.filter((h) => h.sent).map((h) => `#${h.step}: ${h.text.replace(/\s+/g, " ").slice(0, 200)}`).join(" | ") || "none"}

EMAIL THREAD (oldest first):
${transcript.slice(-9000)}${deps.researchText(research)}${greetingLine(fuGreet(env), seq.lead_name)}`;

  const learned = deps.learnedRulesText ? await deps.learnedRulesText(env, { channel: "followup", brand: brand.key }) : "";
  const body = JSON.stringify({
    model: env.CLAUDE_MODEL,
    max_tokens: 1500,
    system: deps.buildSystemPrompt(env, calendly, brand) + followupPrompt(n, cfg(env).steps, daysQuiet, seq.awaiting_answer) + learned,
    messages: [{ role: "user", content: user }],
  });
  let res;
  let err = "";
  for (const wait of [0, 2000, 5000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    res = await fetch(CLAUDE_URL, {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body,
    });
    if (res.ok) break;
    err = `Claude ${res.status}: ${(await res.text()).slice(0, 200)}`;
    if (![403, 408, 429, 500, 502, 503, 504, 529].includes(res.status)) break;
  }
  if (!res.ok) throw new Error(err);
  const data = await res.json();
  const text = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  const obj = parseJsonAnswer(text);
  const draft = applyGreeting(cleanStyle(deps.cleanCalendlyLinks(String(obj.draft || "").trim())), fuGreet(env), seq.lead_name, "email");
  return {
    brand: brand.team,
    action: obj.action === "NO_REPLY" ? "NO_REPLY" : "DRAFT",
    draft,
    note: String(obj.note_for_human || ""),
    warnings: [...new Set([...deps.lintDraft(draft, 0), ...styleIssues(draft), ...humanIssues(draft)])],
  };
}

function cardBlocks(rec, deps, doneLine) {
  const { section, esc, quote } = deps;
  const ago = Math.max(1, Math.round((Date.now() - rec.lead_last_at) / 86400e3));
  const blocks = [
    section(`*Follow-up ${rec.step} of ${rec.steps}* · Email · writing as *${esc(rec.brand)}*\n*${esc(rec.lead_name)}* ${esc(rec.lead_email)} · ${esc(rec.campaign_name)} · last heard from ${ago} day${ago === 1 ? "" : "s"} ago`),
    section(`*Their last message:*\n${quote(String(rec.lead_last_text || "").slice(0, 600))}`),
  ];
  if (rec.our_last_text) blocks.push(section(`*Our last message:*\n${quote(rec.our_last_text.slice(0, 600))}`));
  blocks.push(section(`*${rec.sent_text ? "Sent follow-up" : "Draft follow-up"}:*\n${quote(rec.sent_text || rec.draft)}`));
  const ctx = [];
  if (rec.awaiting_answer) ctx.push("Their last message was never answered, so this answers it and asks one easy question.");
  if (rec.eaccount) ctx.push(`Sends from ${esc(rec.eaccount)}`);
  if (rec.note) ctx.push(`Note: ${esc(rec.note)}`);
  for (const w of rec.warnings || []) ctx.push(`⚠ ${esc(w)}`);
  if (ctx.length) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: ctx.join("\n").slice(0, 2900) }] });
  if (doneLine) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: doneLine }] });
    return blocks;
  }
  const btn = (id, label, style) => ({ type: "button", action_id: id, value: rec.email_id, text: { type: "plain_text", text: label }, ...(style ? { style } : {}) });

  const link = (id, label, url) => (url ? { type: "button", action_id: id, text: { type: "plain_text", text: label }, url } : null);
  blocks.push({ type: "actions", elements: [
    btn("fu_approve", "Approve & send", "primary"), btn("fu_edit", "Edit"), btn("fu_skip", "Skip this one"), btn("fu_stop", "Stop follow-ups", "danger"),
    link("open_thread", "Open thread", rec.thread_link), link("open_unibox", "Open in Unibox", rec.unibox_url),
  ].filter(Boolean) });
  return blocks;
}

async function updateCard(env, deps, rec, line) {
  if (!rec?.channel || !rec?.ts) return;
  await deps.slackApi(env, "chat.update", { channel: rec.channel, ts: rec.ts, text: line, blocks: cardBlocks(rec, deps, line) });
}

async function closeCard(env, deps, id, line, status = "closed") {
  if (!deps) return;
  const lock = await deps.swapDraft(env, id, "pending", (r) => ({ ...r, status, acted_at: Date.now() }));
  if (lock.ok) await updateCard(env, deps, lock.current, line);
}

async function postToChannel(env, deps, msg) {
  const channel = cfg(env).channel;
  try {
    return await deps.slackPost(env, channel, msg);
  } catch (err) {
    if (!/channel_not_found|not_in_channel/.test(err.message) || !env.SLACK_REPLIES_CHANNEL || channel === env.SLACK_REPLIES_CHANNEL) throw err;
    const out = await deps.slackPost(env, env.SLACK_REPLIES_CHANNEL, msg);
    await deps.slackPost(env, env.SLACK_REPLIES_CHANNEL, { thread_ts: out.ts, text: `FOLLOWUP_CHANNEL ${channel} failed (${err.message}): invite the bot there or fix the ID. Posted here instead.` }).catch(() => {});
    return out;
  }
}

async function pendingReplyLeads(env, deps) {
  const out = new Set();
  const list = await env.HANDOFF_KV.list({ prefix: "pend:" });
  for (const k of list.keys.slice(0, 200)) {
    const rec = await deps.loadDraft(env, k.name.slice(5)).catch(() => null);
    if (rec?.status === "pending" && rec.lead_email) out.add(String(rec.lead_email).toLowerCase());
  }
  return out;
}

async function listLeads(env, filter, maxPages = 5) {
  const headers = { Authorization: `Bearer ${env.INSTANTLY_API_KEY}`, "Content-Type": "application/json" };
  const all = [];
  let after;
  for (let i = 0; i < maxPages; i++) {
    const r = await fetch(`${INSTANTLY}/leads/list`, { method: "POST", headers, body: JSON.stringify({ filter, limit: 100, ...(after ? { starting_after: after } : {}) }) });
    if (!r.ok) throw new Error(`Instantly leads/list ${filter} ${r.status}`);
    const j = await r.json();
    const items = j.items || [];
    all.push(...items);
    if (items.length < 100 || !j.next_starting_after) break;
    after = j.next_starting_after;
  }
  return all;
}

export async function discoverLeads(env, deps, opts = {}) {
  const c = cfg(env);
  const out = { started: [], skipped: [], errors: [] };
  const act = await activeAccounts(env);
  if (!act) { out.errors.push("could not read active accounts from Instantly; discovery skipped"); return out; }
  const now = Date.now();
  const byEmail = new Map();
  for (const f of ["FILTER_LEAD_INTERESTED", "FILTER_LEAD_CUSTOM_LABEL_POSITIVE", "FILTER_VAL_REPLIED"]) {
    try { for (const l of await listLeads(env, f)) if (l.email && !byEmail.has(l.email.toLowerCase())) byEmail.set(l.email.toLowerCase(), l); }
    catch (err) { out.errors.push(err.message); }
  }
  const waiting = await pendingReplyLeads(env, deps).catch(() => new Set());
  const headers = { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` };
  for (const [email, l] of byEmail) {
    if (out.started.length >= (opts.max || DISCOVER_MAX_NEW)) break;
    const lastReply = Date.parse(l.timestamp_last_reply || "") || 0;
    const interest = l.lt_interest_status;
    const why = (r) => out.skipped.push(`${email}: ${r}`);
    if (!lastReply || now - lastReply > c.lookbackMs) continue;
    if (l.status === -1 || l.status === -2) { why("bounced or unsubscribed"); continue; }
    if (interest !== undefined && interest !== null) {
      if (BLOCKED_INTEREST.has(interest) || interest < 0) { why(`status ${interest}`); continue; }
      if (!c.interest.has(interest)) { why(`label ${interest} not in FOLLOWUP_INTEREST`); continue; }
    } else if (!c.unlabeled) { why("replied, no label"); continue; }
    if (l.last_contacted_from && !isActive(act, l.last_contacted_from)) { why(`old account ${l.last_contacted_from}`); continue; }
    if (waiting.has(email)) { why("reply card waiting in Slack"); continue; }
    const existing = await loadSeq(env, email);
    if (existing && (existing.status === "active" || (existing.started_at || 0) >= lastReply)) continue;

    let items = [];
    try {
      const r = await fetch(`${INSTANTLY}/emails?${new URLSearchParams({ lead: email, limit: "30", sort_order: "desc" })}`, { headers });
      items = r.ok ? ((await r.json()).items || []) : [];
    } catch (err) { out.errors.push(`${email}: ${err.message}`); continue; }
    const theirs = items.filter((e) => e.ue_type === 2 && !e.is_auto_reply).sort((a, b) => when(b) - when(a));
    const ours = items.filter((e) => e.ue_type === 3 || e.ue_type === 1 || e.ue_type === 4).sort((a, b) => when(b) - when(a));
    const leadLast = theirs[0];
    if (!leadLast) { why("no reply email found"); continue; }
    const eaccount = String(leadLast.eaccount || ours[0]?.eaccount || l.last_contacted_from || "").toLowerCase();
    if (!isActive(act, eaccount)) { why(`old account ${eaccount}`); continue; }
    const ourLast = ours[0];
    const answered = ourLast && when(ourLast) > when(leadLast);
    const lastAt = answered ? when(ourLast) : when(leadLast);
    const campaignId = leadLast.campaign_id || l.campaign || "";
    const campaignName = act.campaigns[campaignId] || "";
    const b = deps.brandFor(env, { campaign_id: campaignId, campaign_name: campaignName });
    const rec = {
      lead_email: email,
      lead_name: [l.first_name, l.last_name].filter(Boolean).join(" ") || email,
      eaccount,
      email_id: leadLast.id,
      subject: leadLast.subject ? (/^re:/i.test(leadLast.subject) ? leadLast.subject : `Re: ${leadLast.subject}`) : "Re:",
      campaign_name: campaignName,
      campaign_id: campaignId,
      brand_key: b.key,
      created_at: when(leadLast),
      latest: stripHtml(leadLast.body?.text || leadLast.body?.html || leadLast.content_preview || ""),
      awaiting_answer: !answered,
    };
    if (!opts.dry) {
      const seq = await startSequence(env, deps, rec, lastAt, answered ? "discovered" : "discovered_unanswered");
      if (!seq) { why("not started"); continue; }
    }
    out.started.push(`${email} (${answered ? "we replied" : "their message unanswered"} ${new Date(lastAt).toISOString().slice(0, 16).replace("T", " ")} UTC, via ${eaccount})`);
  }
  return out;
}

export async function runFollowups(env, deps, opts = {}) {
  const c = cfg(env);
  const out = { enabled: c.on, dry: Boolean(opts.dry), due: [], drafted: [], stopped: [], restarted: [], inactive: [], discovered: null, errors: [] };
  if (!c.on) return out;
  const dow = new Date().getUTCDay();
  if (c.skipWeekends && (dow === 0 || dow === 6) && !opts.force) return { ...out, skipped: "weekend" };

  const act = await activeAccounts(env, !opts.tick);
  out.active_accounts = act ? act.list.length : "unknown (Instantly not readable, no account filter this run)";

  if (!opts.tick || opts.discover) {
    try { out.discovered = await discoverLeads(env, deps, { dry: opts.dry }); }
    catch (err) { out.errors.push(`discovery: ${err.message}`); }
  }

  const now = Date.now();
  const list = await env.HANDOFF_KV.list({ prefix: "fuseq:" });

  if (act && !opts.dry) {
    for (const k of list.keys) {
      const m = k.metadata || {};
      if (m.s !== "active" || (m.a && act.set.has(m.a))) continue;
      const seq = await loadSeq(env, k.name.slice(6));
      if (!seq || seq.status !== "active" || isActive(act, seq.eaccount)) { if (seq && !m.a) await saveSeq(env, seq); continue; }
      const pending = seq.pending;
      seq.status = "stopped"; seq.stop_reason = `account ${seq.eaccount} is no longer active`; seq.pending = null; seq.pending_since = 0;
      await saveSeq(env, seq);
      await logFu(env, "stopped", seq, { r: "inactive" });
      if (pending) await closeCard(env, deps, pending, `Closed: ${deps.esc(seq.eaccount)} is an old inbox we no longer send from, so this lead is skipped.`).catch(() => {});
      out.inactive.push(`${seq.lead_email} (${seq.eaccount})`);
    }
  }

  const fresh = await env.HANDOFF_KV.list({ prefix: "fuseq:" });
  const due = fresh.keys.filter((k) => k.metadata?.s === "active" && !k.metadata?.p && (k.metadata?.d || 0) <= now)
    .sort((a, b) => (a.metadata.d || 0) - (b.metadata.d || 0)).slice(0, opts.tick ? TICK_MAX : BATCH_MAX);
  out.due = due.map((k) => k.name.slice(6));
  if (opts.dry) return out;

  let header = Boolean(opts.tick);
  for (const k of due) {
    const seq = await loadSeq(env, k.name.slice(6));
    if (!seq || seq.status !== "active" || seq.pending) continue;
    try {
      if (!isActive(act, seq.eaccount)) continue;
      if (seq.step >= c.steps) {

        seq.status = "done"; seq.stop_reason = `all ${c.steps} follow-ups sent`;
        await saveSeq(env, seq); continue;
      }
      const dueNow = seq.last_our_at + gapAfter(c, seq.step);
      if (dueNow > now) { seq.due_at = dueNow; await saveSeq(env, seq); continue; }
      const thread = await threadState(env, seq);
      if (thread.leadAfter) {

        if (seq.step > 0) await logFu(env, "reply", seq);
        seq.status = "stopped"; seq.stop_reason = "lead replied";
        await saveSeq(env, seq); out.stopped.push(seq.lead_email); continue;
      }
      if (thread.oursAfter) {

        seq.last_our_at = when(thread.oursAfter); seq.due_at = seq.last_our_at + gapAfter(c, seq.step); seq.awaiting_answer = false;
        await saveSeq(env, seq); out.restarted.push(seq.lead_email); continue;
      }
      const n = seq.step + 1;
      const ai = await draftFollowup(env, deps, seq, n, thread);
      if (ai.action === "NO_REPLY") {
        seq.status = "stopped"; seq.stop_reason = `AI: ${ai.note || "should not follow up"}`;
        await saveSeq(env, seq); await logFu(env, "stopped", seq, { r: "ai" }); out.stopped.push(seq.lead_email); continue;
      }
      if (!header) {
        header = true;
        await postToChannel(env, deps, { text: `Follow-ups for today: ${due.length} lead${due.length === 1 ? "" : "s"} went quiet. Review the cards below.` }).catch(() => {});
      }
      const ourLast = [...thread.messages].reverse().find((m) => m.from_us);
      const leadLast = [...thread.messages].reverse().find((m) => !m.from_us);
      const rec = {
        kind: "followup",
        email_id: `fu:${seq.lead_email}:${n}:${now}`,
        status: "pending",
        seq_email: seq.lead_email,
        step: n,
        steps: c.steps,
        lead_name: seq.lead_name,
        lead_email: seq.lead_email,
        eaccount: seq.eaccount,
        campaign_name: seq.campaign_name,
        brand: ai.brand,
        awaiting_answer: Boolean(seq.awaiting_answer && n === 1),
        lead_last_at: leadLast?.at || seq.lead_last_at,
        lead_last_text: leadLast?.text || seq.lead_last_text,
        our_last_text: ourLast?.text || "",
        draft: ai.draft,
        note: ai.note,
        warnings: ai.warnings,
        thread_link: seq.thread_channel && seq.thread_ts ? await deps.permalink(env, seq.thread_channel, seq.thread_ts).catch(() => "") : "",
        unibox_url: seq.unibox_url || "",
        created_at: Date.now(),
      };
      const msg = await postToChannel(env, deps, { text: `Follow-up ${n} of ${c.steps}: ${seq.lead_name}`, blocks: cardBlocks(rec, deps), unfurl_links: false });
      rec.channel = msg.channel; rec.ts = msg.ts;
      await deps.saveDraft(env, rec);
      seq.pending = rec.email_id; seq.pending_since = Date.now(); seq.reminded = false;
      await saveSeq(env, seq);
      out.drafted.push(`${seq.lead_email} (#${n})`);
    } catch (err) {
      out.errors.push(`${seq.lead_email}: ${err.message}`);
    }
  }
  return out;
}

const THREAD_CHECK_EVERY_MS = 14 * 60e3;
const THREAD_CHECKS_PER_RUN = 25;

export async function followupReminders(env, deps) {
  if (!cfg(env).on) return;
  const c = cfg(env);
  const now = Date.now();
  const list = await env.HANDOFF_KV.list({ prefix: "fuseq:" });
  let checks = 0;
  const waiting = list.keys.filter((k) => k.metadata?.s === "active" && k.metadata?.p)
    .sort((a, b) => (a.metadata.k || 0) - (b.metadata.k || 0));
  for (const k of waiting) {
    if (checks >= THREAD_CHECKS_PER_RUN || now - (k.metadata.k || 0) < THREAD_CHECK_EVERY_MS || now - k.metadata.p < 5 * 60e3) continue;
    checks++;
    const seq = await loadSeq(env, k.name.slice(6));
    if (!seq?.pending) continue;
    let thread;
    try { thread = await threadState(env, seq); } catch (err) { console.warn(`Follow-up thread check failed for ${seq.lead_email}: ${err.message}`); continue; }
    const id = seq.pending;
    seq.last_check = now;
    if (thread.leadAfter) {
      if (seq.step > 0) await logFu(env, "reply", seq);
      seq.status = "stopped"; seq.stop_reason = "lead replied"; seq.pending = null; seq.pending_since = 0;
      await saveSeq(env, seq);
      await closeCard(env, deps, id, `Not needed: ${deps.esc(seq.lead_name)} replied ${deps.slackTime(when(thread.leadAfter))}. Their reply has its own card.`).catch(() => {});
      continue;
    }
    if (thread.oursAfter) {

      const o = thread.oursAfter;
      const card = await deps.loadDraft(env, id).catch(() => null);
      const step = card?.step || seq.step + 1;
      const at = when(o);
      seq.step = step;
      seq.history.push({ step, sent: true, text: String(o.content_preview || "").slice(0, 300), at, by: "unibox" });
      seq.last_our_at = at; seq.due_at = at + gapAfter(c, step); seq.pending = null; seq.pending_since = 0; seq.awaiting_answer = false;
      if (seq.step >= c.steps) { seq.status = "done"; seq.stop_reason = `all ${c.steps} follow-ups sent`; }
      await saveSeq(env, seq);
      await logFu(env, "sent", seq, { u: 1 });
      const preview = String(o.content_preview || "").replace(/\s+/g, " ").slice(0, 120);
      await closeCard(env, deps, id, `Sent from Unibox by ${deps.esc(o.from_address_email || o.eaccount || "the team")} ${deps.slackTime(at)}${preview ? `: "${deps.esc(preview)}"` : ""}. Counted as follow-up ${step}${seq.status === "done" ? " (last one)" : `; next in ${hours(gapAfter(c, step))}h if no reply`}.`, "sent_elsewhere").catch(() => {});
      continue;
    }
    await saveSeq(env, seq);
  }

  for (const k of list.keys) {
    const m = k.metadata || {};
    if (m.s !== "active" || !m.p) continue;
    const age = now - m.p;
    if (age < REMIND_MS || (age < EXPIRE_MS && m.r)) continue;
    const seq = await loadSeq(env, k.name.slice(6));
    if (!seq?.pending) continue;
    const card = await deps.loadDraft(env, seq.pending).catch(() => null);
    if (age >= EXPIRE_MS) {
      seq.status = "stopped"; seq.stop_reason = "card waited over 48h";
      const id = seq.pending; seq.pending = null; seq.pending_since = 0;
      await saveSeq(env, seq);
      await logFu(env, "stopped", seq, { r: "expired" });
      await closeCard(env, deps, id, "Expired: this follow-up waited over 48 hours, so the sequence stopped. Reply from Unibox if still needed.", "expired").catch(() => {});
    } else if (card?.channel) {
      const who = String(env.SLACK_APPROVERS || "").split(",").map((s) => s.trim()).filter(Boolean).map((u) => `<@${u}>`).join(" ");
      await deps.slackPost(env, card.channel, { thread_ts: card.ts, text: `${who} this follow-up for ${seq.lead_name} has waited 24 hours. It expires in 24 hours.` }).catch(() => {});
      seq.reminded = true;
      await saveSeq(env, seq);
    }
  }
}

function editModal(rec) {
  const pt = (t) => ({ type: "plain_text", text: String(t).slice(0, 75) });
  return {
    type: "modal", callback_id: "fu_edit_modal", private_metadata: rec.email_id,
    title: pt(`Edit follow-up ${rec.step}`), submit: pt("Send"), close: pt("Cancel"),
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `To *${String(rec.lead_email).replace(/[<>&]/g, "")}*, in the same email thread.` } },
      { type: "input", block_id: "body", label: pt("Follow-up"), element: { type: "plain_text_input", action_id: "text", multiline: true, initial_value: String(rec.draft || "").slice(0, 2900) } },
    ],
  };
}

export async function handleFollowupAction(env, ctx, deps, payload, action, userId) {
  const rec = await deps.loadDraft(env, action.value);
  if (!rec) {
    ctx.waitUntil(deps.ephemeral(payload.response_url, "This follow-up was not found (older than 7 days?)."));
    return new Response("");
  }
  if (rec.status !== "pending") {
    ctx.waitUntil(deps.ephemeral(payload.response_url, `Already ${rec.status}${rec.acted_by ? ` by <@${rec.acted_by}>` : ""}.`));
    return new Response("");
  }
  if (action.action_id === "fu_edit") {
    await deps.slackApi(env, "views.open", { trigger_id: payload.trigger_id, view: editModal(rec) });
    return new Response("");
  }
  if (action.action_id === "fu_approve") ctx.waitUntil(sendFollowup(env, deps, rec, rec.draft, userId, payload.response_url, false));
  if (action.action_id === "fu_skip") ctx.waitUntil(skipOrStop(env, deps, rec, userId, "skip"));
  if (action.action_id === "fu_stop") ctx.waitUntil(skipOrStop(env, deps, rec, userId, "stop"));
  return new Response("");
}

export async function handleFollowupView(env, ctx, deps, payload, userId) {
  const view = payload.view || {};
  const rec = await deps.loadDraft(env, view.private_metadata);
  if (!rec) return Response.json({ response_action: "errors", errors: { body: "Follow-up not found." } });
  const text = String(view.state?.values?.body?.text?.value || "").trim();
  if (!text) return Response.json({ response_action: "errors", errors: { body: "Follow-up cannot be empty." } });
  ctx.waitUntil(sendFollowup(env, deps, rec, text, userId, null, true));
  return Response.json({ response_action: "clear" });
}

async function tell(env, deps, rec, responseUrl, userId, text) {
  if (responseUrl) return deps.ephemeral(responseUrl, text).catch(() => {});
  if (rec.channel) return deps.slackPost(env, rec.channel, { thread_ts: rec.ts, text: `<@${userId}> ${text}` }).catch(() => {});
}

async function skipOrStop(env, deps, rec, userId, what) {
  const c = cfg(env);
  const lock = await deps.swapDraft(env, rec.email_id, "pending", (r) => ({ ...r, status: what === "skip" ? "skipped" : "stopped", acted_by: userId, acted_at: Date.now() }));
  if (!lock.ok) return;
  const seq = await loadSeq(env, rec.seq_email);
  if (seq && seq.pending === rec.email_id) {
    seq.pending = null; seq.pending_since = 0;
    if (what === "stop") {
      seq.status = "stopped"; seq.stop_reason = `stopped by ${userId}`;
    } else {
      seq.step = rec.step;
      seq.history.push({ step: rec.step, skipped: true, at: Date.now() });
      seq.due_at = Date.now() + gapAfter(c, seq.step);
      seq.awaiting_answer = false;
      if (seq.step >= c.steps) seq.status = "done";
    }
    await saveSeq(env, seq);
    await logFu(env, what === "skip" ? "skipped" : "stopped", { ...seq, step: rec.step }, { r: what === "stop" ? "button" : "" });
  }
  await updateCard(env, deps, lock.current, what === "skip"
    ? `Skipped by <@${userId}>.${rec.step >= c.steps ? " That was the last step." : ` Follow-up ${rec.step + 1} comes in the next batch.`}`
    : `Follow-ups stopped by <@${userId}>. Nothing more goes to this lead.`);
}

async function sendFollowup(env, deps, rec, rawText, userId, responseUrl, edited) {
  const c = cfg(env);
  const text = deps.cleanCalendlyLinks(rawText);
  const lock = await deps.swapDraft(env, rec.email_id, "pending", (r) => ({ ...r, status: "sending", acted_by: userId, acted_at: Date.now() }));
  if (!lock.ok) return tell(env, deps, rec, responseUrl, userId, `Already ${lock.current?.status || "closed"}. Nothing sent.`);
  const card = lock.current;
  const seq = await loadSeq(env, card.seq_email);
  const release = async (status, line) => {
    card.status = status;
    await deps.saveDraft(env, card);
    await updateCard(env, deps, card, line).catch(() => {});
  };
  if (!seq || seq.status !== "active" || seq.pending !== card.email_id) {
    await release("closed", "Closed: this lead's follow-ups were stopped or restarted. Nothing sent.");
    return tell(env, deps, card, responseUrl, userId, "Not sent: the sequence for this lead is no longer running.");
  }

  let thread = null;
  try { thread = await threadState(env, seq); } catch (err) { console.warn(`Follow-up thread check skipped: ${err.message}`); }
  if (thread?.leadAfter) {
    seq.status = "stopped"; seq.stop_reason = "lead replied"; seq.pending = null; seq.pending_since = 0;
    if (seq.step > 0) await logFu(env, "reply", seq);
    await saveSeq(env, seq);
    await release("closed", `Not sent: ${deps.esc(seq.lead_name)} replied ${deps.slackTime(when(thread.leadAfter))}. Clicked by <@${userId}>.`);
    return tell(env, deps, card, responseUrl, userId, "Not sent: the lead replied, so the follow-ups stopped.");
  }
  if (thread?.oursAfter) {
    seq.last_our_at = when(thread.oursAfter); seq.due_at = seq.last_our_at + gapAfter(c, seq.step); seq.pending = null; seq.pending_since = 0; seq.awaiting_answer = false;
    await saveSeq(env, seq);
    await release("closed", `Not sent: someone on the team wrote ${deps.slackTime(seq.last_our_at)}. The follow-up clock restarted from that message.`);
    return tell(env, deps, card, responseUrl, userId, "Not sent: a teammate already wrote in this thread.");
  }

  const res = await fetch(`${INSTANTLY}/emails/reply`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.INSTANTLY_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reply_to_uuid: seq.reply_uuid,
      eaccount: seq.eaccount,
      subject: seq.subject,
      body: { text: deps.textWithLinks(text, []), html: deps.textToHtml(text, []) },
    }),
  });
  if (!res.ok) {
    const err = (await res.text()).slice(0, 300);
    card.status = "pending"; card.acted_by = null;
    await deps.saveDraft(env, card);
    return deps.slackPost(env, card.channel, { thread_ts: card.ts, text: `Send FAILED (Instantly ${res.status}): ${err}. The follow-up is still pending.` }).catch(() => {});
  }

  const sentAt = Date.now();
  card.status = "sent"; card.sent_text = text; card.sent_at = sentAt;
  card.edited = Boolean(edited && text.trim() !== String(card.draft || "").trim());
  await deps.saveDraft(env, card);
  if (card.edited && deps.recordFeedback) await deps.recordFeedback(env, { kind: "edit", channel: "followup", rec: card, finalText: text, userId });
  seq.step = card.step;
  seq.history.push({ step: card.step, sent: true, text, at: sentAt, by: userId });
  seq.last_our_at = sentAt; seq.due_at = sentAt + gapAfter(c, seq.step); seq.pending = null; seq.pending_since = 0; seq.awaiting_answer = false;
  if (seq.step >= c.steps) { seq.status = "done"; seq.stop_reason = `all ${c.steps} follow-ups sent`; }
  await saveSeq(env, seq);
  await logFu(env, "sent", seq, { ed: card.edited ? 1 : 0 });
  await updateCard(env, deps, card, `Sent${card.edited ? " (edited)" : ""} by <@${userId}> ${deps.slackTime(sentAt)}${seq.status === "done" ? " · last follow-up, sequence done" : ` · next one in ${hours(gapAfter(c, seq.step))}h if no reply`}`);
  if (seq.thread_channel && seq.thread_ts) {
    await deps.slackPost(env, seq.thread_channel, { thread_ts: seq.thread_ts, text: `Follow-up ${card.step} of ${c.steps} sent by <@${userId}>.` }).catch(() => {});
  }
}

export async function backfillSequences(env, deps, opts = {}) {
  const days = Math.min(Math.max(Number(opts.days) || 5, 1), 14);
  const out = { dry: Boolean(opts.dry), days, started: [], skipped: [] };
  const now = Date.now();
  for (let i = 0; i <= days; i++) {
    const list = await env.HANDOFF_KV.list({ prefix: `log:${day(now - i * 86400e3)}:` });
    for (const k of list.keys) {
      const m = k.metadata || {};
      const id = k.name.split(":").slice(2).join(":");
      if (!["sent", "answered_elsewhere"].includes(m.s)) continue;
      if (NEVER_FOLLOW.test(String(m.i || ""))) { out.skipped.push(`${id}: ${m.i}`); continue; }
      const rec = await deps.loadDraft(env, id).catch(() => null);
      if (!rec?.lead_email) { out.skipped.push(`${id}: draft not found`); continue; }
      const at = rec.sent_at || rec.answered_elsewhere?.at || m.t1 || rec.acted_at;
      if (!at || now - at > days * 86400e3) continue;
      const existing = await loadSeq(env, rec.lead_email);
      if (existing && existing.status === "active") { out.skipped.push(`${rec.lead_email}: already has a sequence`); continue; }
      if (existing && existing.started_at > at) { out.skipped.push(`${rec.lead_email}: newer sequence already ran`); continue; }
      if (!opts.dry) await startSequence(env, deps, rec, at, "backfill");
      out.started.push(`${rec.lead_email} (our reply ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC)`);
    }
  }
  return out;
}

export async function handleFollowupRoute(env, url, deps) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  try {
    if (url.pathname.endsWith("/accounts")) {
      const act = await activeAccounts(env, true);
      const c = cfg(env);
      return Response.json(act ? {
        active_accounts: act.list, count: act.list.length, running_campaigns: act.running,
        cadence_hours: c.gapsMs.map(hours), steps: c.steps, interest_values: [...c.interest], include_unlabeled_replies: c.unlabeled,
      } : { error: "Could not read accounts/campaigns from Instantly" });
    }
    if (url.pathname.endsWith("/discover")) {
      return Response.json(await discoverLeads(env, deps, { dry: url.searchParams.get("dry") === "1" }));
    }
    if (url.pathname.endsWith("/backfill")) {
      return Response.json(await backfillSequences(env, deps, { days: url.searchParams.get("days"), dry: url.searchParams.get("dry") === "1" }));
    }
    if (url.pathname.endsWith("/list")) {
      const list = await env.HANDOFF_KV.list({ prefix: "fuseq:" });
      return Response.json(list.keys.map((k) => ({
        lead: k.name.slice(6), campaign: k.metadata?.c || "", status: k.metadata?.s, step: k.metadata?.n, stop_reason: k.metadata?.x || "",
        due: k.metadata?.d ? new Date(k.metadata.d).toISOString() : "", card_waiting_since: k.metadata?.p ? new Date(k.metadata.p).toISOString() : "",
      })));
    }
    return Response.json(await runFollowups(env, deps, { dry: url.searchParams.get("dry") === "1", force: url.searchParams.get("force") === "1" }));
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

function parseJsonAnswer(text) {
  const t = String(text || "").replace(/```(?:json)?/gi, "");
  const start = t.indexOf("{"), end = t.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error(`Claude did not return JSON (answer started: ${JSON.stringify(t.slice(0, 120))})`);
  return JSON.parse(t.slice(start, end + 1));
}