import { bookingStats } from "./calendly.js";
import { feedbackStats } from "./learning.js";
// Weekly outbound report (Feature 4). Posted every Monday to SLACK_REPORT_CHANNEL
// (falls back to SLACK_REPLIES_CHANNEL). Read-only: it only reads Instantly analytics and our own logs.
//
// Where the numbers come from
//   Email:      Instantly  GET /campaigns/analytics  (this week and the week before, for the arrows)
//   Reply desk: one small log entry per reply card  (KV  log:<YYYY-MM-DD>:<email_id>, summary in metadata)
//               written by index.js every time a draft changes (pending, sent, rejected, ...)
//   LinkedIn:   one entry per handoff run           (KV  hlog:<YYYY-MM-DD>:<time>)
//   PodPitch:   one entry per run that posted       (KV  pplog:<YYYY-MM-DD>:<time>)
// Log entries live 60 days.

const INSTANTLY_BASE = "https://api.instantly.ai/api/v2";
const DAY = 24 * 3600 * 1000;
export const LOG_TTL_SECONDS = 60 * 24 * 3600;
const PENDING_EXPIRY_MS = 48 * 3600 * 1000;

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const startOfDay = (ms) => Math.floor(ms / DAY) * DAY;

/* ---------- writing the logs (called from index.js) ---------- */

// One entry per reply card, overwritten as its status changes. Never throws.
export async function logDraft(env, rec) {
  try {
    if (!rec?.email_id || !rec.created_at || rec.status === "processing" || rec.status === "sending") return;
    if (rec.kind === "followup") return;   // follow-ups have their own log (fulog:)
    const meta = {
      s: rec.status,
      a: rec.action || "",
      i: String(rec.intent || "").slice(0, 30),
      c: String(rec.campaign_name || "").slice(0, 70),
      b: String(rec.brand || "").slice(0, 30),
      e: rec.edited ? 1 : 0,
      t0: rec.created_at,
      t1: rec.sent_at || rec.acted_at || 0,
      u: rec.acted_by || "",
      p: (rec.podcasts || []).length,
      pt: rec.podcast_thread ? 1 : 0,
      pe: rec.podcast_error ? 1 : 0,
      w: (rec.warnings || []).length,
    };
    await env.HANDOFF_KV.put(`log:${day(rec.created_at)}:${rec.email_id}`, "1", { metadata: meta, expirationTtl: LOG_TTL_SECONDS });
  } catch (err) {
    console.warn(`Report log failed for ${rec?.email_id}: ${err.message}`);
  }
}

export async function logHandoff(env, s) {
  try {
    if (!s || s.dryRun) return;
    const now = Date.now();
    await env.HANDOFF_KV.put(`hlog:${day(now)}:${now}`, "1", {
      metadata: { m: s.moved || 0, f: s.failed || 0, n: s.skippedNoLinkedIn || 0 }, expirationTtl: LOG_TTL_SECONDS,
    });
  } catch (err) {
    console.warn(`Handoff log failed: ${err.message}`);
  }
}

// kind: "replies" (host replies posted) or "matches" (new-match digest)
export async function logPodpitch(env, kind, report) {
  try {
    if (!report || report.dry) return;
    const posted = report.posted || [];
    const n = kind === "matches" ? posted.reduce((t, p) => t + (p.new_matches || 0), 0) : posted.length;
    if (!n) return;
    const now = Date.now();
    await env.HANDOFF_KV.put(`pplog:${day(now)}:${now}:${kind}`, "1", { metadata: { k: kind, n }, expirationTtl: LOG_TTL_SECONDS });
  } catch (err) {
    console.warn(`PodPitch log failed: ${err.message}`);
  }
}

/* ---------- building the report ---------- */

async function listMeta(env, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await env.HANDOFF_KV.list({ prefix, cursor, limit: 1000 });
    for (const k of page.keys) out.push({ name: k.name, ...(k.metadata || {}) });
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}

async function logsBetween(env, base, from, to) {
  const all = [];
  for (let t = from; t < to; t += DAY) all.push(...(await listMeta(env, `${base}:${day(t)}:`)));
  return all;
}

// Cards from before the log existed (old KV drafts): read them once so the first reports are complete.
async function legacyDrafts(env, from, to, known, cap = 300) {
  const out = [];
  let cursor;
  let reads = 0;
  do {
    const page = await env.HANDOFF_KV.list({ prefix: "draft:", cursor, limit: 1000 });
    for (const k of page.keys) {
      const id = k.name.slice(6);
      if (known.has(id) || reads >= cap) continue;
      reads++;
      const v = await env.HANDOFF_KV.get(k.name).catch(() => null);
      const r = v ? JSON.parse(v) : null;
      if (!r?.created_at || r.created_at < from || r.created_at >= to || r.status === "processing") continue;
      out.push({ name: `legacy:${id}`, s: r.status, a: r.action || "", i: r.intent || "", c: r.campaign_name || "", b: r.brand || "",
        e: r.edited ? 1 : 0, t0: r.created_at, t1: r.sent_at || 0, u: r.acted_by || "", p: (r.podcasts || []).length,
        pt: r.podcast_thread ? 1 : 0, pe: r.podcast_error ? 1 : 0, w: (r.warnings || []).length });
    }
    cursor = page.list_complete || reads >= cap ? null : page.cursor;
  } while (cursor);
  return out;
}

async function instantlyAnalytics(env, from, to) {
  const qs = new URLSearchParams({ start_date: day(from), end_date: day(to - DAY) });
  const res = await fetch(`${INSTANTLY_BASE}/campaigns/analytics?${qs}`, { headers: { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` } });
  if (!res.ok) throw new Error(`Instantly analytics ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const data = await res.json();
  return Array.isArray(data) ? data : data.items || data.result || [];
}

const sum = (rows, f) => rows.reduce((t, r) => t + (Number(r[f]) || 0), 0);
const pct = (a, b) => (b ? `${Math.round((a / b) * 1000) / 10}%` : "–");
const n = (x) => Number(x || 0).toLocaleString("en-US");
const pl = (x, one, many = `${one}s`) => `${n(x)} ${Number(x) === 1 ? one : many}`;
function arrow(now, before) {
  if (!before && !now) return "";
  if (!before) return " (new)";
  const d = Math.round(((now - before) / before) * 100);
  return d === 0 ? " (same as last week)" : ` (${d > 0 ? "▲" : "▼"}${Math.abs(d)}% vs last week)`;
}
function countBy(rows, f) {
  const m = new Map();
  for (const r of rows) { const k = r[f] || "unknown"; m.set(k, (m.get(k) || 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}
function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function duration(ms) {
  if (!ms) return "–";
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} min`;
  const h = Math.round((min / 60) * 10) / 10;
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}
const range = (from, to) => {
  const f = (ms) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return `${f(from)} – ${f(to - DAY)}`;
};

export async function buildWeeklyReport(env, opts = {}) {
  const days = Math.min(Math.max(Number(opts.days) || 7, 1), 28);
  const to = startOfDay(Date.now());
  const from = to - days * DAY;
  const prevFrom = from - days * DAY;
  const errors = [];

  // Email (Instantly)
  let rows = [];
  let prevRows = [];
  try {
    [rows, prevRows] = await Promise.all([instantlyAnalytics(env, from, to), instantlyAnalytics(env, prevFrom, from)]);
  } catch (err) {
    errors.push(err.message);
  }
  const email = {
    sent: sum(rows, "emails_sent_count"), prevSent: sum(prevRows, "emails_sent_count"),
    newLeads: sum(rows, "new_leads_contacted_count"),
    replied: sum(rows, "reply_count_unique"), prevReplied: sum(prevRows, "reply_count_unique"),
    auto: sum(rows, "reply_count_automatic_unique"),
    opps: sum(rows, "total_opportunities"), prevOpps: sum(prevRows, "total_opportunities"),
    oppValue: sum(rows, "total_opportunity_value"),
    bounced: sum(rows, "bounced_count"),
    campaigns: rows.filter((r) => r.emails_sent_count || r.reply_count).sort((a, b) => b.emails_sent_count - a.emails_sent_count),
  };

  // Reply desk
  const cards = await logsBetween(env, "log", from, to);
  const prevCards = await logsBetween(env, "log", prevFrom, from);
  if (opts.legacy !== false) {
    const known = new Set([...cards, ...prevCards].map((c) => c.name.split(":").pop()));
    cards.push(...(await legacyDrafts(env, from, to, known).catch((e) => { errors.push(`old drafts: ${e.message}`); return []; })));
  }
  const now = Date.now();
  const st = (s) => cards.filter((c) => c.s === s);
  const sent = st("sent");
  const desk = {
    total: cards.length, prevTotal: prevCards.length,
    drafted: cards.filter((c) => c.a === "DRAFT").length,
    escalated: cards.filter((c) => c.a === "ESCALATE").length,
    noReply: cards.filter((c) => c.a === "NO_REPLY" || c.s === "no_reply").length,
    sent: sent.length,
    sentAsIs: sent.filter((c) => !c.e).length,
    sentEdited: sent.filter((c) => c.e).length,
    rejected: st("rejected").length,
    handled: st("handled").length,
    elsewhere: st("answered_elsewhere").length,
    waiting: cards.filter((c) => c.s === "pending" && now - c.t0 <= PENDING_EXPIRY_MS).length,
    expired: cards.filter((c) => c.s === "pending" && now - c.t0 > PENDING_EXPIRY_MS).length,
    medianToSend: median(sent.filter((c) => c.t1 > c.t0).map((c) => c.t1 - c.t0)),
    warnings: cards.filter((c) => c.w).length,
    intents: countBy(cards, "i").slice(0, 5),
    brands: countBy(cards, "b"),
    campaigns: countBy(cards, "c"),
    people: countBy(sent.filter((c) => c.u), "u"),
    podThreads: cards.filter((c) => c.pt).length,
    podWithShows: cards.filter((c) => c.p > 0).length,
    podErrors: cards.filter((c) => c.pe).length,
  };

  // LinkedIn + PodPitch
  const hl = await logsBetween(env, "hlog", from, to);
  const linkedin = { runs: hl.length, moved: sum(hl, "m"), failed: sum(hl, "f"), noLinkedIn: sum(hl, "n") };
  const pp = await logsBetween(env, "pplog", from, to);
  const podpitch = {
    hostReplies: sum(pp.filter((x) => x.k === "replies"), "n"),
    newMatches: sum(pp.filter((x) => x.k === "matches"), "n"),
  };

  // Follow-ups (fulog: written by followups.js)
  const fl = await logsBetween(env, "fulog", from, to);
  const ev = (e) => fl.filter((x) => x.e === e);
  const followups = {
    started: ev("started").length,
    sent: ev("sent").length,
    edited: ev("sent").filter((x) => x.ed).length,
    skipped: ev("skipped").length,
    stopped: ev("stopped").length,
    expired: ev("stopped").filter((x) => x.r === "expired").length,
    repliesByStep: [1, 2, 3, 4, 5, 6].map((k) => ev("reply").filter((x) => x.n === k).length),
  };

  // Self-learning: how much the team still edits, and how many learned rules are active
  const learning = await feedbackStats(env, from, to).catch(() => null);
  const prevLearning = await feedbackStats(env, prevFrom, from).catch(() => null);
  if (learning) learning.prevAvgChanged = prevLearning?.avgChanged || 0;

  const bookings = await bookingStats(env, from, to).catch(() => null);

  return { from, to, days, range: range(from, to), email, desk, linkedin, podpitch, followups, learning, bookings, errors };
}

/* ---------- Slack message (REPORT_FORMAT "slack": the whole report inside Slack) ---------- */

// Plain-text warnings, shared by the Slack message and the web page.
export function reportFlags(r) {
  const e = r.email, d = r.desk, f = r.followups || {};
  const flags = [];
  for (const c of e.campaigns) {
    if (c.emails_sent_count >= 200 && c.bounced_count / c.emails_sent_count > 0.03) {
      flags.push(`${c.campaign_name} bounce rate is ${pct(c.bounced_count, c.emails_sent_count)} (keep it under 3%): clean the list or check the inboxes.`);
    }
  }
  if (d.expired) flags.push(`${d.expired} reply card${d.expired > 1 ? "s were" : " was"} never answered within 48 hours.`);
  if (d.sent >= 5 && d.sentEdited / d.sent > 0.5) flags.push(`More than half of sent drafts were edited first: check #outbound-edits for patterns to add to the guidance.`);
  if (d.podErrors >= 3) flags.push(`PodPitch did not answer ${d.podErrors} times, so those drafts had no show picks.`);
  if (e.sent && e.prevSent && e.sent < e.prevSent * 0.6) flags.push(`Sending dropped ${Math.round((1 - e.sent / e.prevSent) * 100)}% from last week: check campaign status and inbox health.`);
  if (f.expired) flags.push(`${pl(f.expired, "follow-up card")} expired without approval: check #tpx-followups daily.`);
  if (r.linkedin.failed) flags.push(`${r.linkedin.failed} LinkedIn handoffs failed: see #aimfox-updates.`);
  return flags;
}

export function reportBlocks(r, esc) {
  const e = r.email;
  const d = r.desk;
  const section = (text) => ({ type: "section", text: { type: "mrkdwn", text: String(text).slice(0, 2990) } });
  const blocks = [
    { type: "header", text: { type: "plain_text", text: `Weekly outbound report · ${r.range}`, emoji: false } },
  ];

  // Email
  const camp = e.campaigns.slice(0, 8).map((c) =>
    `• ${esc(c.campaign_name)}: ${n(c.emails_sent_count)} sent · ${n(c.reply_count_unique)} replied · ${n(c.total_opportunities)} opp. · bounce ${pct(c.bounced_count, c.emails_sent_count)}`);
  blocks.push(section(
    `*Email (Instantly)*\n` +
    `${n(e.sent)} emails sent${arrow(e.sent, e.prevSent)} · ${n(e.newLeads)} new leads contacted\n` +
    `${n(e.replied)} leads replied${arrow(e.replied, e.prevReplied)}${e.auto ? ` (${n(e.auto)} automatic replies)` : ""} · reply rate ${pct(e.replied, e.newLeads)}\n` +
    `${n(e.opps)} opportunities${arrow(e.opps, e.prevOpps)}${e.oppValue ? ` · $${n(e.oppValue)} pipeline value` : ""} · bounce rate ${pct(e.bounced, e.sent)}` +
    (camp.length ? `\n${camp.join("\n")}` : "")));

  // Reply desk
  const outcome = [
    `${d.sent} sent (${d.sentAsIs} as written, ${d.sentEdited} edited)`,
    d.elsewhere && `${d.elsewhere} answered in Unibox`,
    d.handled && `${d.handled} marked handled`,
    d.rejected && `${d.rejected} rejected`,
    d.waiting && `${d.waiting} still waiting`,
    d.expired && `${d.expired} never answered (over 48h)`,
  ].filter(Boolean).join(" · ");
  blocks.push(section(
    `*Reply desk (Slack cards)*\n` +
    `${pl(d.total, "reply", "replies")} came in${arrow(d.total, d.prevTotal)}: ${d.drafted} drafted · ${d.escalated} needed a human · ${d.noReply} no reply needed\n` +
    `${outcome}\n` +
    `Drafts sent as written: ${pct(d.sentAsIs, d.sent)} · median time to send: ${duration(d.medianToSend)}` +
    (d.intents.length ? `\nTop intents: ${d.intents.map(([k, v]) => `${esc(k)} ${v}`).join(" · ")}` : "") +
    (d.brands.length > 1 ? `\nBy company: ${d.brands.map(([k, v]) => `${esc(k)} ${v}`).join(" · ")}` : "") +
    (d.people.length ? `\nSent by: ${d.people.map(([u, v]) => `<@${u}> ${v}`).join(" · ")}` : "")));

  // Podcasts + LinkedIn
  blocks.push(section(
    `*Podcasts (PodPitch)*\n` +
    `${pl(d.podThreads, "podcast reply", "podcast replies")} · ${pl(d.podWithShows, "draft")} with real show picks${d.podErrors ? ` · PodPitch did not answer ${pl(d.podErrors, "time")}` : ""}\n` +
    `${pl(r.podpitch.hostReplies, "host reply", "host replies")} posted for clients · ${pl(r.podpitch.newMatches, "new podcast match", "new podcast matches")}`));
  blocks.push(section(
    `*LinkedIn (Aimfox)*\n` +
    (r.linkedin.runs
      ? `${n(r.linkedin.moved)} leads moved to Aimfox · ${r.linkedin.failed} failed · ${r.linkedin.noLinkedIn} had no LinkedIn (${pl(r.linkedin.runs, "daily run")})`
      : "No handoff runs logged this week.")));

  const f = r.followups || { started: 0, sent: 0, repliesByStep: [] };
  if (f.started || f.sent) {
    const replies = f.repliesByStep.map((v, i) => (v ? `after #${i + 1}: ${v}` : "")).filter(Boolean).join(" · ");
    blocks.push(section(
      `*Follow-ups*\n` +
      `${pl(f.started, "sequence")} started · ${pl(f.sent, "follow-up")} sent (${f.edited} edited) · ${f.skipped} skipped · ${f.stopped} stopped${f.expired ? ` (${f.expired} expired unapproved)` : ""}\n` +
      `Lead replies after a follow-up: ${replies || "none yet"}`));
  }

  if (r.bookings && (r.bookings.booked || r.bookings.canceled)) {
    const B = r.bookings;
    blocks.push(section(`*Calls booked (Calendly)*\n${pl(B.booked, "call")} booked · ${B.rescheduled} rescheduled · ${B.canceled} cancelled · ${pl(B.noShows, "no-show")}` +
      `${B.byCampaign.length ? `\nBy campaign: ${B.byCampaign.map(([k, v]) => `${esc(k)} ${v}`).join(" · ")}` : ""}` +
      `\n${B.afterFollowup} after a follow-up · ${B.direct} direct / other${B.byAccount.length ? ` · ${B.byAccount.map(([k, v]) => `${esc(k)} ${v}`).join(" · ")}` : ""}`));
  }

  if (r.learning && (r.learning.edits || r.learning.activeRules)) {
    const L = r.learning;
    blocks.push(section(`*Learning from edits*\n${pl(L.edits, "edited draft")} · average ${L.avgChanged}% of a draft changed${L.prevAvgChanged ? ` (last week ${L.prevAvgChanged}%)` : ""} · ${L.writes} written by hand · ${L.rejects} rejected · ${pl(L.activeRules, "learned rule")} active`));
  }

  // Worth a look
  const flags = reportFlags(r).map(esc);
  if (flags.length) blocks.push(section(`*Worth a look*\n${flags.map((f) => `• ${f}`).join("\n")}`));
  if (r.errors.length) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `Some numbers are missing: ${esc(r.errors.join("; ")).slice(0, 400)}` }] });
  return blocks;
}

/* ---------- web page version (REPORT_FORMAT "link", the default) ---------- */

const REPORT_TTL = 180 * 24 * 3600;   // report pages stay available 6 months

// Short Slack message: headline numbers + a button to the full page.
function linkBlocks(r, url, esc) {
  const e = r.email, d = r.desk;
  const flags = reportFlags(r);
  const section = (text) => ({ type: "section", text: { type: "mrkdwn", text: String(text).slice(0, 2990) } });
  return [
    { type: "header", text: { type: "plain_text", text: `Weekly outbound report · ${r.range}`, emoji: false } },
    section(`*${n(e.sent)}* emails sent${arrow(e.sent, e.prevSent)}\n*${n(e.replied)}* leads replied${arrow(e.replied, e.prevReplied)} · *${n(e.opps)}* opportunities${e.oppValue ? ` ($${n(e.oppValue)})` : ""}\n` +
      `*${d.sent}* replies sent from Slack · *${d.elsewhere}* answered in Unibox${d.expired ? ` · *${d.expired}* never answered` : ""}` +
      (r.bookings?.booked ? `\n*${r.bookings.booked}* call${r.bookings.booked === 1 ? "" : "s"} booked${r.bookings.noShows ? ` · ${r.bookings.noShows} no-show` : ""}` : "") +
      (flags.length ? `\n:warning: ${pl(flags.length, "thing", "things")} worth a look inside` : "")),
    { type: "actions", elements: [{ type: "button", action_id: "open_report", style: "primary", text: { type: "plain_text", text: "Open full report" }, url }] },
  ];
}

const h = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function renderReportHtml(r) {
  const e = r.email, d = r.desk, f = r.followups || { repliesByStep: [] };
  const flags = reportFlags(r);
  const delta = (now, before) => {
    if (!before) return "";
    const p = Math.round(((now - before) / before) * 100);
    return p === 0 ? `<span class="d">same as last week</span>` : `<span class="d ${p > 0 ? "up" : "down"}">${p > 0 ? "▲" : "▼"} ${Math.abs(p)}% vs last week</span>`;
  };
  const tile = (label, value, sub = "") => `<div class="tile"><div class="l">${h(label)}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;
  const bars = (rows, total) => rows.map(([k, v]) =>
    `<div class="bar"><span class="bk">${h(k)}</span><span class="bt"><span class="bf" style="width:${total && v ? Math.max(2, Math.round((v / total) * 100)) : 0}%"></span></span><span class="bv">${v}</span></div>`).join("");
  const outcomes = [
    ["Sent as written", d.sentAsIs], ["Sent after edits", d.sentEdited], ["Answered in Unibox", d.elsewhere],
    ["Marked handled", d.handled], ["Rejected", d.rejected], ["Still waiting", d.waiting], ["Never answered (48h)", d.expired],
  ].filter(([, v]) => v);
  const camps = e.campaigns.map((c) => `<tr><td>${h(c.campaign_name)}</td><td>${n(c.emails_sent_count)}</td><td>${n(c.reply_count_unique)}</td>` +
    `<td>${pct(c.reply_count_unique, c.new_leads_contacted_count)}</td><td>${n(c.total_opportunities)}</td><td class="${c.emails_sent_count >= 200 && c.bounced_count / c.emails_sent_count > 0.03 ? "warn" : ""}">${pct(c.bounced_count, c.emails_sent_count)}</td></tr>`).join("");
  const stepReplies = (f.repliesByStep || []).slice(0, 4).map((v, i) => [`After follow-up ${i + 1}`, v]);
  const generated = new Date(r.generated_at || Date.now()).toUTCString().replace(" GMT", " UTC");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Outbound report ${h(r.range)}</title>
<style>
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1c1a;--mute:#6b6862;--line:#e6e3dd;--acc:#2f6fdb;--good:#1f8a4c;--bad:#c2410c;--track:#eeebe5}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1d1b;--ink:#f1efe9;--mute:#a19d95;--line:#2f2d2a;--acc:#6ea0ff;--good:#4cc27e;--bad:#ff8a5c;--track:#2a2826}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif}
main{max-width:980px;margin:0 auto;padding:32px 16px 64px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:17px;margin:0 0 14px}.meta{color:var(--mute);font-size:13px;margin-bottom:24px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin-bottom:16px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px}
.tile{border:1px solid var(--line);border-radius:10px;padding:12px 14px}.tile .l{color:var(--mute);font-size:12.5px}.tile .v{font-size:26px;font-weight:650;margin-top:2px}.tile .s{font-size:12.5px;color:var(--mute);min-height:18px}
.d.up{color:var(--good)}.d.down{color:var(--bad)}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line)}th{color:var(--mute);font-weight:500;font-size:12.5px}
td:not(:first-child),th:not(:first-child){text-align:right;white-space:nowrap}td.warn{color:var(--bad);font-weight:600}
.bar{display:grid;grid-template-columns:minmax(120px,190px) 1fr 40px;gap:10px;align-items:center;margin:6px 0;font-size:14px}
.bt{height:10px;background:var(--track);border-radius:6px;overflow:hidden}.bf{display:block;height:100%;background:var(--acc);border-radius:6px}.bv{text-align:right;font-variant-numeric:tabular-nums}
.two{display:grid;grid-template-columns:1fr 1fr;gap:24px}@media (max-width:720px){.two{grid-template-columns:1fr}.tile .v{font-size:22px}section{padding:16px}.bar{grid-template-columns:minmax(110px,150px) 1fr 32px}}
ul.flags{margin:0;padding-left:18px}ul.flags li{margin:4px 0}.flagbox{border-color:var(--bad)}
.note{color:var(--mute);font-size:13px}.wrap{overflow-x:auto}
</style></head><body><main>
<h1>Weekly outbound report</h1>
<div class="meta">${h(r.range)} · generated ${h(generated)} · TPX + ASIE outbound</div>

${flags.length ? `<section class="flagbox"><h2>Worth a look</h2><ul class="flags">${flags.map((x) => `<li>${h(x)}</li>`).join("")}</ul></section>` : ""}

<section><h2>Email (Instantly)</h2>
<div class="tiles">
${tile("Emails sent", n(e.sent), delta(e.sent, e.prevSent))}
${tile("Leads replied", n(e.replied), delta(e.replied, e.prevReplied))}
${tile("Reply rate", pct(e.replied, e.newLeads), `${n(e.newLeads)} new leads contacted`)}
${tile("Opportunities", n(e.opps), e.oppValue ? `$${n(e.oppValue)} pipeline` : delta(e.opps, e.prevOpps))}
${tile("Bounce rate", pct(e.bounced, e.sent), `${n(e.bounced)} bounced`)}
</div>
${e.auto ? `<p class="note">${n(e.auto)} of the replies were automatic (out of office and similar).</p>` : ""}
${camps ? `<div class="wrap"><table><thead><tr><th>Campaign</th><th>Sent</th><th>Replied</th><th>Reply rate</th><th>Opp.</th><th>Bounce</th></tr></thead><tbody>${camps}</tbody></table></div>` : ""}
</section>

<section><h2>Reply desk (Slack cards)</h2>
<div class="tiles">
${tile("Replies came in", d.total, delta(d.total, d.prevTotal))}
${tile("Drafted by AI", d.drafted, `${d.escalated} needed a human · ${d.noReply} no reply needed`)}
${tile("Sent from Slack", d.sent, `${pct(d.sentAsIs, d.sent)} as written`)}
${tile("Median time to send", duration(d.medianToSend), "card posted to email sent")}
</div>
<div class="two" style="margin-top:18px">
<div><h2>What happened to the cards</h2>${bars(outcomes, d.total) || `<p class="note">No cards this week.</p>`}</div>
<div><h2>What leads said</h2>${bars(d.intents, d.total) || `<p class="note">No replies this week.</p>`}
${d.brands.length ? `<h2 style="margin-top:18px">By company</h2>${bars(d.brands, d.total)}` : ""}</div>
</div>
</section>

${f.started || f.sent ? `<section><h2>Follow-ups</h2>
<div class="tiles">
${tile("Sequences started", f.started)}${tile("Follow-ups sent", f.sent, `${f.edited || 0} edited`)}${tile("Skipped", f.skipped || 0)}${tile("Stopped", f.stopped || 0, f.expired ? `${f.expired} expired unapproved` : "")}
</div>
<div style="margin-top:18px"><h2>Lead replies after each step</h2>${bars(stepReplies, Math.max(1, ...stepReplies.map(([, v]) => v)))}</div>
</section>` : ""}

${r.bookings && (r.bookings.booked || r.bookings.canceled) ? `<section><h2>Calls booked (Calendly)</h2>
<div class="tiles">
${tile("Calls booked", r.bookings.booked, `${r.bookings.afterFollowup} after a follow-up · ${r.bookings.direct} direct`)}
${tile("Rescheduled", r.bookings.rescheduled)}${tile("Cancelled", r.bookings.canceled)}${tile("No-shows", r.bookings.noShows)}
</div>
${r.bookings.byCampaign.length ? `<div style="margin-top:18px"><h2>By campaign</h2>${bars(r.bookings.byCampaign, r.bookings.booked)}</div>` : ""}
${r.bookings.byAccount.length ? `<div style="margin-top:18px"><h2>By Calendly account</h2>${bars(r.bookings.byAccount, r.bookings.booked)}</div>` : ""}
</section>` : ""}

${r.learning && (r.learning.edits || r.learning.activeRules) ? `<section><h2>Learning from edits</h2>
<div class="tiles">
${tile("Drafts edited before send", r.learning.edits, `${r.learning.writes} written by hand · ${r.learning.rejects} rejected`)}
${tile("Average change per edit", `${r.learning.avgChanged}%`, r.learning.prevAvgChanged ? `last week ${r.learning.prevAvgChanged}% (lower is better)` : "lower is better")}
${tile("Learned rules active", r.learning.activeRules, "approved in #outbound-edits")}
</div></section>` : ""}

<section class="two">
<div><h2>Podcasts (PodPitch)</h2>
<div class="tiles">${tile("Podcast replies", d.podThreads)}${tile("Drafts with real shows", d.podWithShows)}${tile("Host replies for clients", r.podpitch.hostReplies)}${tile("New podcast matches", r.podpitch.newMatches)}</div>
${d.podErrors ? `<p class="note">PodPitch did not answer ${d.podErrors} times.</p>` : ""}</div>
<div><h2>LinkedIn (Aimfox)</h2>
${r.linkedin.runs ? `<div class="tiles">${tile("Moved to Aimfox", n(r.linkedin.moved))}${tile("Failed", r.linkedin.failed)}${tile("No LinkedIn URL", r.linkedin.noLinkedIn)}</div><p class="note">${pl(r.linkedin.runs, "daily run")}.</p>` : `<p class="note">No handoff runs logged this week.</p>`}</div>
</section>

${r.errors?.length ? `<p class="note">Some numbers are missing: ${h(r.errors.join("; "))}</p>` : ""}
</main></body></html>`;
}

export async function runWeeklyReport(env, deps, opts = {}) {
  const r = await buildWeeklyReport(env, opts);
  r.generated_at = Date.now();
  let channel = env.SLACK_REPORT_CHANNEL || env.SLACK_REPLIES_CHANNEL;
  let note = "";
  let url = "";
  if (env.REPORT_FORMAT !== "slack") {
    // Snapshot of this week's numbers behind an unguessable link (the page shows the week as it was).
    const id = crypto.randomUUID();
    if (!opts.dry) await env.HANDOFF_KV.put(`wr:${id}`, JSON.stringify(r), { expirationTtl: REPORT_TTL });
    url = `${(env.PUBLIC_URL || "https://tpx-handoff.tpx-outbound.workers.dev").replace(/\/$/, "")}/r/${id}`;
  }
  if (!opts.dry) {
    const msg = {
      text: `Weekly outbound report ${r.range}: ${r.email.sent} sent, ${r.email.replied} replied, ${r.desk.sent} replies sent from Slack`,
      blocks: url ? linkBlocks(r, url, deps.esc) : reportBlocks(r, deps.esc),
      unfurl_links: false,
    };
    try {
      await deps.slackPost(env, channel, msg);
    } catch (err) {
      // Wrong ID, or a private channel the bot was never invited to: post in the replies channel instead.
      const fallback = env.SLACK_REPLIES_CHANNEL;
      if (!/channel_not_found|not_in_channel|is_archived/.test(err.message) || !fallback || fallback === channel) {
        throw new Error(`${err.message} (channel ${channel})`);
      }
      note = `SLACK_REPORT_CHANNEL ${channel} failed (${err.message.replace(/^Slack chat\.postMessage: /, "")}): invite the bot there or fix the ID. Posted in the replies channel instead.`;
      msg.blocks = [...msg.blocks, { type: "context", elements: [{ type: "mrkdwn", text: deps.esc(note) }] }];
      await deps.slackPost(env, fallback, msg);
      channel = fallback;
    }
  }
  return { posted: !opts.dry, channel, note, url, ...r };
}

// GET /r/<id>: the saved report page.
export async function handleReportPage(env, id) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new Response("Not found", { status: 404 });
  const v = await env.HANDOFF_KV.get(`wr:${id}`);
  if (!v) return new Response("This report link has expired.", { status: 404 });
  return new Response(renderReportHtml(JSON.parse(v)), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, max-age=300", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" },
  });
}