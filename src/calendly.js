// Calendly bookings -> #bookings in Slack.
//
// Two Calendly accounts send events here: AI Search Engineers (secret CALENDLY_TOKEN_ASIE) and
// Aman's Trustpoint Xposure account (secret CALENDLY_TOKEN_TPX). /calendly/setup registers a webhook on each
// (events: invitee.created, invitee.canceled, invitee_no_show.created), signed with a key kept in KV.
//
// On a booking:
//   1. #bookings card: lead, call time (their time + PKT), which Calendly link / account, source (Instantly campaign,
//      follow-up step, or direct), what we pitched, their booking-form answers, links to the conversation.
//   2. Their follow-up sequence stops; waiting reply / follow-up cards for them close ("Booked a call").
//   3. A note goes into the lead's conversation thread.
//   4. About an hour before the call, a pre-call brief is posted under the booking card.
//   5. The lead's status in Instantly changes: booked -> "Meeting booked", cancelled -> back to "Interested",
//      no-show -> "No show". Turn off with INSTANTLY_STATUS_SYNC = "false".
// Reschedules update the card, cancellations and no-shows are marked. Everything is logged for the weekly report.
// Calendly: only creates/deletes our own webhook subscriptions. Instantly: only the lead interest status is changed.

const CAL = "https://api.calendly.com";
const INSTANTLY = "https://api.instantly.ai/api/v2";
const BOOKING_TTL = 120 * 24 * 3600;
const LOG_TTL = 365 * 24 * 3600;
const BRIEF_BEFORE_MS = 60 * 60e3;
const EVENTS = ["invitee.created", "invitee.canceled", "invitee_no_show.created"];
const STATUS = { booked: { value: 2, label: "Meeting booked" }, canceled: { value: 1, label: "Interested" }, noshow: { value: -4, label: "No show" } };

const ACCOUNTS = {
  asie: { secret: "CALENDLY_TOKEN_ASIE", label: "AI Search Engineers" },
  tpx: { secret: "CALENDLY_TOKEN_TPX", label: "Trustpoint Xposure (Aman)" },
};
const accounts = (env) => Object.entries(ACCOUNTS).filter(([, a]) => env[a.secret]).map(([key, a]) => ({ key, ...a, token: env[a.secret] }));
const publicUrl = (env) => (env.PUBLIC_URL || "https://tpx-handoff.tpx-outbound.workers.dev").replace(/\/$/, "");
const hookUrl = (env, key) => `${publicUrl(env)}/calendly/webhook?acct=${key}`;
const channelOf = (env) => env.SLACK_BOOKINGS_CHANNEL || env.SLACK_REPLIES_CHANNEL;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

async function hash(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function cal(token, method, path, body) {
  const res = await fetch(path.startsWith("http") ? path : `${CAL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403
      ? " (token missing a permission: it needs Webhooks read+write, Users read, Scheduled events read, Event types read)"
      : "";
    const need = data?.required_scopes || data?.details?.required_scopes;
    throw new Error(`Calendly ${method} ${path.replace(CAL, "")} ${res.status}: ${(data?.message || data?.title || text).toString().slice(0, 200)}` +
      `${need ? ` Required: ${[].concat(need).join(", ")}.` : ""}${hint}`);
  }
  return data;
}

/* ---------- setup: register the webhooks ---------- */

// /calendly/setup?key=RUN_SECRET[&dry=1][&reset=1]
export async function setupWebhooks(env, opts = {}) {
  const out = [];
  if (!accounts(env).length) return [{ error: "No Calendly token saved (CALENDLY_TOKEN_ASIE / CALENDLY_TOKEN_TPX)." }];
  for (const a of accounts(env)) {
    const row = { account: a.key, label: a.label };
    try {
      const me = (await cal(a.token, "GET", "/users/me")).resource;
      row.user = `${me.name} <${me.email}>`;
      row.scheduling_url = me.scheduling_url;
      const qs = new URLSearchParams({ organization: me.current_organization, user: me.uri, scope: "user", count: "100" });
      const subs = (await cal(a.token, "GET", `/webhook_subscriptions?${qs}`)).collection || [];
      const ours = subs.filter((s) => String(s.callback_url || "").startsWith(`${publicUrl(env)}/calendly/webhook`));
      row.existing = ours.map((s) => ({ url: s.callback_url, state: s.state, events: s.events }));
      if (opts.dry) { out.push(row); continue; }
      if (opts.reset) {
        for (const s of ours) await cal(a.token, "DELETE", s.uri);
        ours.length = 0;
      }
      if (ours.some((s) => s.state === "active" && s.callback_url === hookUrl(env, a.key))) {
        row.result = "already registered";
      } else {
        const signingKey = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
        await env.HANDOFF_KV.put(`cal:sk:${a.key}`, signingKey);
        const created = await cal(a.token, "POST", "/webhook_subscriptions", {
          url: hookUrl(env, a.key), events: EVENTS, organization: me.current_organization, user: me.uri, scope: "user", signing_key: signingKey,
        });
        row.result = `registered (${created.resource?.state || "ok"})`;
      }
    } catch (err) {
      row.error = err.message;
    }
    out.push(row);
  }
  return out;
}

/* ---------- incoming webhook ---------- */

async function verify(env, acct, request, raw) {
  const key = await env.HANDOFF_KV.get(`cal:sk:${acct}`);
  if (!key) return false;
  const header = request.headers.get("Calendly-Webhook-Signature") || "";
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=")));
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 15 * 60) return false;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`${parts.t}.${raw}`));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex.length !== parts.v1.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ parts.v1.charCodeAt(i);
  return diff === 0;
}

export async function handleCalendlyWebhook(request, env, ctx, url, deps) {
  const acct = url.searchParams.get("acct");
  if (!ACCOUNTS[acct]) return new Response("unknown account", { status: 400 });
  const raw = await request.text();
  if (!(await verify(env, acct, request, raw))) return new Response("bad signature", { status: 401 });
  let body;
  try { body = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
  const id = await hash(`${body.event}|${body.payload?.uri || body.payload?.invitee || ""}|${body.created_at || ""}`);
  if (await env.HANDOFF_KV.get(`cal:seen:${id}`)) return new Response("duplicate");
  await env.HANDOFF_KV.put(`cal:seen:${id}`, "1", { expirationTtl: 30 * 24 * 3600 });
  ctx.waitUntil(processEvent(env, deps, acct, body).catch((err) =>
    deps.slackPost(env, env.SLACK_ESCALATIONS_CHANNEL, { text: `Calendly event failed (${body.event}): ${err.message}` }).catch(() => {})));
  return new Response("ok");
}

async function processEvent(env, deps, acct, body) {
  const p = body.payload || {};
  if (body.event === "invitee.created") return onBooked(env, deps, acct, p);
  if (body.event === "invitee.canceled") return p.rescheduled ? null : onCanceled(env, deps, acct, p);
  if (body.event === "invitee_no_show.created") return onNoShow(env, deps, acct, p);
  return null;
}

/* ---------- where the lead came from ---------- */

const stripHtml = (h) => String(h || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const when = (e) => Date.parse(e.timestamp_email || e.timestamp_created || "") || 0;

async function findSource(env, deps, email) {
  const src = { kind: "direct", email };
  const headers = { Authorization: `Bearer ${env.INSTANTLY_API_KEY}`, "Content-Type": "application/json" };
  try {
    // Their emails with us (newest first): which campaign, their last reply, our last message.
    const r = await fetch(`${INSTANTLY}/emails?${new URLSearchParams({ lead: email, limit: "30", sort_order: "desc" })}`, { headers });
    const items = r.ok ? ((await r.json()).items || []) : [];
    if (items.length) {
      src.kind = "instantly";
      const leadMsgs = items.filter((e) => e.ue_type === 2 && !e.is_auto_reply).sort((a, b) => when(b) - when(a));
      const ours = items.filter((e) => e.ue_type === 3 || e.ue_type === 1).sort((a, b) => when(b) - when(a));
      src.campaign_id = (leadMsgs[0] || items[0]).campaign_id || "";
      src.their_last = leadMsgs[0] ? { at: when(leadMsgs[0]), text: stripHtml(leadMsgs[0].body?.text || leadMsgs[0].content_preview).slice(0, 300) } : null;
      src.our_last = ours[0] ? { at: when(ours[0]), text: stripHtml(ours[0].body?.text || ours[0].body?.html || ours[0].content_preview).slice(0, 400), from: ours[0].from_address_email || ours[0].eaccount } : null;
      src.messages = items.slice(0, 8).reverse().map((e) => ({ us: e.ue_type !== 2, at: when(e), text: stripHtml(e.body?.text || e.body?.html || e.content_preview).slice(0, 500) }));
    }
    if (src.campaign_id) {
      const c = await fetch(`${INSTANTLY}/campaigns/${src.campaign_id}`, { headers });
      if (c.ok) src.campaign = (await c.json()).name || "";
    }
    // Lead record: company, title (best effort).
    const l = await fetch(`${INSTANTLY}/leads/list`, { method: "POST", headers, body: JSON.stringify({ search: email, limit: 5 }) });
    if (l.ok) {
      const all = ((await l.json()).items || []).filter((x) => String(x.email || "").toLowerCase() === email);
      src.leads = all.map((x) => ({ id: x.id, campaign: x.campaign || "" })).filter((x) => x.id);
      const lead = all.find((x) => x.campaign === src.campaign_id) || all[0];
      if (lead) {
        src.company = lead.company_name || lead.payload?.companyName || "";
        src.title = lead.payload?.jobTitle || lead.job_title || "";
        src.website = lead.website || lead.payload?.website || "";
        if (!src.campaign_id && lead.campaign) { src.kind = "instantly"; src.campaign_id = lead.campaign; }
      }
    }
  } catch (err) {
    src.error = err.message;
  }
  if (src.campaign) {
    const b = deps.brandFor(env, { campaign_id: src.campaign_id, campaign_name: src.campaign });
    src.brand = b.team;
    src.pitch = /AEO|audit|AI Search/i.test(src.campaign) ? "AI visibility audit (getting named by ChatGPT and other AI tools)"
      : /podcast/i.test(src.campaign) ? "Podcast guest features"
      : /warm/i.test(src.campaign) ? "Podcast features + AI visibility (warm lead sequence)"
      : "";
  }
  const thread = await env.HANDOFF_KV.get(`lead:${email}`).catch(() => null);
  if (thread) src.thread = JSON.parse(thread);
  src.sequence = await deps.sequenceInfo(env, email).catch(() => null);
  return src;
}

/* ---------- Slack ---------- */

function fmt(iso, tz) {
  try {
    const out = new Intl.DateTimeFormat("en-US", { timeZone: tz || "UTC", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(iso));
    return tz === "Asia/Karachi" ? out.replace(/GMT\+5$/, "PKT") : out;
  } catch { return iso; }
}
const minutes = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 60e3);

function bookingBlocks(b, deps, statusLine) {
  const { section, esc } = deps;
  const s = b.source || {};
  const lines = [];
  lines.push(`*${esc(b.name)}*${s.company ? ` (${esc(s.company)})` : ""} · ${esc(b.email)}${s.title ? ` · ${esc(s.title)}` : ""}`);
  lines.push(`*When:* ${esc(fmt(b.start, "Asia/Karachi"))}${b.timezone && b.timezone !== "Asia/Karachi" ? ` · lead's time ${esc(fmt(b.start, b.timezone))}` : ""} · ${minutes(b.start, b.end)} min`);
  lines.push(`*Booked on:* ${esc(b.account_label)} · ${esc(b.event_name)}${b.host ? ` · host ${esc(b.host)}` : ""}`);
  if (s.kind === "instantly") {
    const seq = s.sequence;
    const fu = seq && seq.step > 0 ? ` · after follow-up ${seq.step}` : "";
    lines.push(`*Source:* Instantly · ${esc(s.campaign || "unknown campaign")}${s.brand ? ` · ${esc(s.brand)}` : ""}${fu}`);
  } else {
    lines.push(`*Source:* Direct / other (no Instantly emails found for this address${s.error ? `; lookup error: ${esc(s.error)}` : ""})`);
  }
  if (s.pitch) lines.push(`*What we pitched:* ${esc(s.pitch)}`);
  if (s.our_last) lines.push(`*Our last message${s.pitch ? "" : " (what we pitched)"}:* "${esc(s.our_last.text.slice(0, 220))}"`);
  if (s.their_last) lines.push(`*Their last reply:* "${esc(s.their_last.text.slice(0, 220))}"`);
  const qa = (b.answers || []).filter((x) => x.answer);
  if (qa.length) lines.push(`*Booking form:*\n${qa.map((x) => `• ${esc(x.question)}: ${esc(String(x.answer).slice(0, 200))}`).join("\n")}`);
  const blocks = [
    { type: "header", text: { type: "plain_text", text: b.rescheduled_from ? "Call rescheduled" : "New call booked" } },
    section(lines.join("\n")),
  ];
  const ctx = [];
  if (b.rescheduled_from) ctx.push(`Moved from ${esc(fmt(b.rescheduled_from, "Asia/Karachi"))}`);
  if (b.followups_stopped) ctx.push(`Follow-ups stopped (was at step ${b.followups_stopped})`);
  if (b.cards_closed) ctx.push(`${b.cards_closed} waiting card${b.cards_closed > 1 ? "s" : ""} closed`);
  if (b.status_line) ctx.push(b.status_line);
  if (statusLine) ctx.push(statusLine);
  if (ctx.length) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: ctx.join(" · ") }] });
  const btn = (id, label, url) => (url ? { type: "button", action_id: id, text: { type: "plain_text", text: label }, url } : null);
  const buttons = [
    btn("open_thread", "Open conversation", b.thread_link),
    btn("open_join", "Join link", b.join_url),
    btn("open_reschedule", "Reschedule link", b.reschedule_url),
  ].filter(Boolean);
  if (buttons.length) blocks.push({ type: "actions", elements: buttons });
  return blocks;
}

// Sets the lead's interest status in Instantly for every campaign they are in. Returns a short line for the card.
async function syncInstantlyStatus(env, b, kind) {
  if (env.INSTANTLY_STATUS_SYNC === "false" || !env.INSTANTLY_API_KEY || !b?.email) return "";
  const st = STATUS[kind];
  const headers = { Authorization: `Bearer ${env.INSTANTLY_API_KEY}`, "Content-Type": "application/json" };
  let leads = b.source?.leads || [];
  if (!leads.length) {
    // Bookings saved before this change (or a failed lookup): find the lead now.
    try {
      const l = await fetch(`${INSTANTLY}/leads/list`, { method: "POST", headers, body: JSON.stringify({ search: b.email, limit: 10 }) });
      if (l.ok) leads = ((await l.json()).items || []).filter((x) => String(x.email || "").toLowerCase() === b.email)
        .map((x) => ({ id: x.id, campaign: x.campaign || "" })).filter((x) => x.id);
    } catch { /* below */ }
  }
  if (!leads.length) return "Instantly status: lead not in Instantly, nothing to update";
  let ok = 0;
  const errors = [];
  for (const lead of leads) {
    try {
      // Main route: the interest-status endpoint (same as changing it in Unibox).
      let r = await fetch(`${INSTANTLY}/leads/update-interest-status`, { method: "POST", headers,
        body: JSON.stringify({ lead_email: b.email, interest_value: st.value, ...(lead.campaign ? { campaign_id: lead.campaign } : {}) }) });
      // Fallback: set the field on the lead record directly.
      if (!r.ok) r = await fetch(`${INSTANTLY}/leads/${lead.id}`, { method: "PATCH", headers, body: JSON.stringify({ lt_interest_status: st.value }) });
      if (r.ok) ok++;
      else errors.push(`${r.status} ${(await r.text()).slice(0, 120)}`);
    } catch (err) { errors.push(err.message); }
  }
  if (ok) return `Instantly status → *${st.label}*${leads.length > 1 ? ` (${ok}/${leads.length} campaigns)` : ""}`;
  console.warn(`Instantly status update failed for ${b.email}: ${errors.join("; ")}`);
  return `:warning: Instantly status not updated (${errors[0] || "unknown error"}). Set it in Unibox.`;
}

async function logBooking(env, event, b, extra = {}) {
  try {
    const now = Date.now();
    await env.HANDOFF_KV.put(`bklog:${day(now)}:${now}:${Math.random().toString(36).slice(2, 6)}`, "1", {
      expirationTtl: LOG_TTL,
      metadata: { e: event, a: b.account, s: b.source?.kind || "", c: String(b.source?.campaign || "").slice(0, 60), b: b.source?.brand || "", f: b.source?.sequence?.step || 0, ...extra },
    });
  } catch { /* report only */ }
}

/* ---------- events ---------- */

async function onBooked(env, deps, acct, p) {
  const ev = p.scheduled_event || {};
  const email = String(p.email || "").toLowerCase();
  const b = {
    id: await hash(p.uri),
    invitee_uri: p.uri,
    account: acct,
    account_label: ACCOUNTS[acct].label,
    name: p.name || [p.first_name, p.last_name].filter(Boolean).join(" ") || email,
    email,
    timezone: p.timezone || "",
    start: ev.start_time,
    end: ev.end_time,
    event_name: ev.name || "Calendly call",
    host: (ev.event_memberships || []).map((m) => m.user_name || m.user_email).filter(Boolean).join(", "),
    join_url: ev.location?.join_url || "",
    reschedule_url: p.reschedule_url || "",
    answers: (p.questions_and_answers || []).map((x) => ({ question: x.question, answer: x.answer })),
    created_at: Date.now(),
  };

  // A reschedule arrives as a new booking pointing at the old one.
  let old = null;
  if (p.old_invitee) {
    const v = await env.HANDOFF_KV.get(`cal:bk:${await hash(p.old_invitee)}`);
    old = v ? JSON.parse(v) : null;
    b.rescheduled_from = old?.start || "";
  }

  b.source = await findSource(env, deps, email);
  if (b.source.thread?.channel) b.thread_link = await deps.permalink(env, b.source.thread.channel, b.source.thread.ts).catch(() => "") || "";

  // Stop follow-ups and close cards still waiting for this lead.
  const callAt = deps.slackTime(Date.parse(b.start));
  const stopped = await deps.stopSequenceFor(env, deps, email, "call booked", `Not needed: ${deps.esc(b.name)} booked a call for ${callAt}.`);
  if (stopped !== null) b.followups_stopped = stopped || "none sent yet";
  b.cards_closed = await deps.closeReplyCardsFor(env, email, `Not needed: ${deps.esc(b.name)} booked a call for ${callAt}.`).catch(() => 0);
  b.status_line = await syncInstantlyStatus(env, b, "booked").catch((e) => `:warning: Instantly status not updated (${e.message})`);

  const channel = channelOf(env);
  let msg;
  if (old?.channel && old?.ts) {
    await deps.slackApi(env, "chat.update", { channel: old.channel, ts: old.ts, text: `Rescheduled: ${b.name}`,
      blocks: bookingBlocks({ ...old, source: old.source || b.source }, deps, `Rescheduled to ${fmt(b.start, "Asia/Karachi")} (see new post)`) }).catch(() => {});
  }
  msg = await deps.slackPost(env, channel, { text: `${b.rescheduled_from ? "Call rescheduled" : "New call booked"}: ${b.name}, ${fmt(b.start, "Asia/Karachi")}`, blocks: bookingBlocks(b, deps), unfurl_links: false });
  b.channel = msg.channel; b.ts = msg.ts;

  // Note in the lead's conversation thread.
  if (b.source.thread?.channel) {
    const link = await deps.permalink(env, b.channel, b.ts).catch(() => "");
    await deps.slackPost(env, b.source.thread.channel, { thread_ts: b.source.thread.ts,
      text: `${b.rescheduled_from ? "Call rescheduled" : "Booked a call"}: ${fmt(b.start, "Asia/Karachi")} on ${b.account_label} · ${b.event_name}${link ? ` (<${link}|booking>)` : ""}` }).catch(() => {});
  }

  const ttl = Math.max(3600, Math.round((Date.parse(b.end) - Date.now()) / 1000) + BOOKING_TTL);
  await env.HANDOFF_KV.put(`cal:bk:${b.id}`, JSON.stringify(b), { expirationTtl: ttl });
  if (Date.parse(b.start) > Date.now()) {
    await env.HANDOFF_KV.put(`cal:up:${b.id}`, "1", { expirationTtl: Math.max(120, Math.round((Date.parse(b.start) - Date.now()) / 1000) + 3600), metadata: { t: Date.parse(b.start) } });
  }
  if (old) await env.HANDOFF_KV.delete(`cal:up:${old.id}`).catch(() => {});
  await logBooking(env, b.rescheduled_from ? "rescheduled" : "booked", b);
}

async function onCanceled(env, deps, acct, p) {
  const v = await env.HANDOFF_KV.get(`cal:bk:${await hash(p.uri)}`);
  const b = v ? JSON.parse(v) : null;
  const who = p.cancellation?.canceled_by || "";
  const reason = p.cancellation?.reason || "";
  const line = `Cancelled${who ? ` by ${who}` : ""}${reason ? `: "${String(reason).slice(0, 200)}"` : ""}`;
  // A reschedule also cancels the old booking; the new booking already set "Meeting booked", so leave it.
  const status = p.rescheduled ? "" : await syncInstantlyStatus(env, b || { email: String(p.email || "").toLowerCase() }, "canceled").catch(() => "");
  if (b) b.status_line = status;
  if (p.rescheduled) return;
  if (b?.channel) {
    await deps.slackApi(env, "chat.update", { channel: b.channel, ts: b.ts, text: `Cancelled: ${b.name}`, blocks: bookingBlocks(b, deps, `:x: ${deps.esc(line)}`) }).catch(() => {});
    await deps.slackPost(env, b.channel, { thread_ts: b.ts, text: `:x: ${line}. Their follow-ups stay stopped; reach out from Unibox if you want to rebook.` }).catch(() => {});
    await env.HANDOFF_KV.delete(`cal:up:${b.id}`).catch(() => {});
    if (b.source?.thread?.channel) await deps.slackPost(env, b.source.thread.channel, { thread_ts: b.source.thread.ts, text: `Call cancelled. ${line}` }).catch(() => {});
    await logBooking(env, "canceled", b);
  } else {
    await deps.slackPost(env, channelOf(env), { text: `:x: Call cancelled: ${p.name || p.email} (${ACCOUNTS[acct].label}). ${line}${status ? ` · ${status}` : ""}` }).catch(() => {});
  }
}

async function onNoShow(env, deps, acct, p) {
  const inviteeUri = p.invitee || p.invitee_uri || "";
  const v = inviteeUri ? await env.HANDOFF_KV.get(`cal:bk:${await hash(inviteeUri)}`) : null;
  const b = v ? JSON.parse(v) : null;
  if (b) b.status_line = await syncInstantlyStatus(env, b, "noshow").catch(() => "");
  if (b?.channel) {
    await deps.slackApi(env, "chat.update", { channel: b.channel, ts: b.ts, text: `No-show: ${b.name}`, blocks: bookingBlocks(b, deps, ":warning: Marked as no-show in Calendly") }).catch(() => {});
    await deps.slackPost(env, b.channel, { thread_ts: b.ts, text: `:warning: ${b.name} was marked as a no-show. Worth a short rebooking email from Unibox${b.reschedule_url ? ` with their reschedule link: ${b.reschedule_url}` : ""}.` }).catch(() => {});
    await logBooking(env, "noshow", b);
  } else {
    await deps.slackPost(env, channelOf(env), { text: `:warning: No-show marked in Calendly (${ACCOUNTS[acct].label}).` }).catch(() => {});
  }
}

/* ---------- pre-call brief (every 15 minutes) ---------- */

export async function preCallBriefs(env, deps) {
  if (!accounts(env).length) return;
  const now = Date.now();
  const list = await env.HANDOFF_KV.list({ prefix: "cal:up:" });
  for (const k of list.keys) {
    const t = k.metadata?.t || 0;
    if (!t || t - now > BRIEF_BEFORE_MS || t < now) continue;
    const id = k.name.slice(7);
    await env.HANDOFF_KV.delete(k.name);
    const v = await env.HANDOFF_KV.get(`cal:bk:${id}`);
    if (!v) continue;
    const b = JSON.parse(v);
    await deps.slackPost(env, b.channel, { thread_ts: b.ts, reply_broadcast: true, text: `Pre-call brief: ${b.name}`, blocks: await briefBlocks(env, deps, b) }).catch((e) => console.warn(`Brief failed: ${e.message}`));
  }
}

async function briefBlocks(env, deps, b) {
  const { section, esc } = deps;
  const s = await findSource(env, deps, b.email).catch(() => b.source || {});
  let research = null;
  try { const v = await env.HANDOFF_KV.get(`research2:${b.email}`); research = v ? JSON.parse(v) : null; } catch { /* none */ }
  const head = `*Pre-call brief: ${esc(b.name)}*${s.company ? ` (${esc(s.company)})` : ""} · starts ${deps.slackTime(Date.parse(b.start))}` +
    `${b.host ? ` · host ${esc(b.host)}` : ""}${b.join_url ? ` · <${b.join_url}|join>` : ""}`;
  const blocks = [section(head)];
  const who = [s.title && `Title: ${esc(s.title)}`, s.website && `Site: ${esc(s.website)}`, s.campaign && `Campaign: ${esc(s.campaign)}${s.brand ? ` (${esc(s.brand)})` : ""}`, s.pitch && `Pitched: ${esc(s.pitch)}`].filter(Boolean);
  if (who.length) blocks.push(section(who.join("\n")));
  if (research && (research.firm_summary || research.pain_points?.length)) {
    const r = [];
    if (research.firm_summary) r.push(`Firm: ${esc(research.firm_summary)}`);
    if (research.profile_note) r.push(`Person: ${esc(research.profile_note)}`);
    for (const p of research.pain_points || []) r.push(`Pain point (${esc(p.source)}): ${esc(p.pain)}. Seen: ${esc(p.evidence)}`);
    const v = research.ai_visibility || {};
    if (v.query && v.found) r.push(`AI search "${esc(v.query)}": ${v.found === "no" ? "*not named*" : esc(v.found)}${v.competitors?.length ? `; named instead: ${esc(v.competitors.join(", "))}` : ""}`);
    blocks.push(section(`*Research*\n${r.join("\n")}`));
  }
  if (s.messages?.length) {
    const conv = s.messages.slice(-6).map((m) => `${m.us ? "*Us:*" : "*Them:*"} ${esc(m.text.slice(0, 260))}`).join("\n");
    blocks.push(section(`*Conversation (latest last)*\n${conv}`));
  }
  const qa = (b.answers || []).filter((x) => x.answer);
  if (qa.length) blocks.push(section(`*Booking form*\n${qa.map((x) => `• ${esc(x.question)}: ${esc(String(x.answer).slice(0, 300))}`).join("\n")}`));
  return blocks;
}

/* ---------- weekly report numbers ---------- */

export async function bookingStats(env, from, to) {
  const rows = [];
  for (let t = from; t < to; t += 86400e3) {
    const list = await env.HANDOFF_KV.list({ prefix: `bklog:${day(t)}:` });
    rows.push(...list.keys.map((k) => k.metadata || {}));
  }
  const booked = rows.filter((r) => r.e === "booked");
  const by = (rs, f) => {
    const m = new Map();
    for (const r of rs) { const k = r[f] || "unknown"; m.set(k, (m.get(k) || 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  return {
    booked: booked.length,
    rescheduled: rows.filter((r) => r.e === "rescheduled").length,
    canceled: rows.filter((r) => r.e === "canceled").length,
    noShows: rows.filter((r) => r.e === "noshow").length,
    byCampaign: by(booked.filter((r) => r.c), "c"),
    byAccount: by(booked, "a").map(([k, v]) => [ACCOUNTS[k]?.label || k, v]),
    afterFollowup: booked.filter((r) => r.f > 0).length,
    direct: booked.filter((r) => r.s !== "instantly").length,
  };
}

/* ---------- backfill: bookings made before the webhooks were connected ---------- */

// Reads upcoming events booked in the last `hours` hours on each account and posts the ones not posted yet.
export async function backfillBookings(env, deps, opts = {}) {
  const hours = Math.min(Math.max(Number(opts.hours) || 48, 1), 24 * 14);
  const since = Date.now() - hours * 3600e3;
  const out = [];
  for (const a of accounts(env)) {
    const row = { account: a.key, posted: [], skipped: [] };
    try {
      const me = (await cal(a.token, "GET", "/users/me")).resource;
      const qs = new URLSearchParams({ user: me.uri, status: "active", min_start_time: new Date().toISOString(), sort: "start_time:asc", count: "100" });
      const events = (await cal(a.token, "GET", `/scheduled_events?${qs}`)).collection || [];
      for (const ev of events.filter((e) => Date.parse(e.created_at) >= since)) {
        const invitees = (await cal(a.token, "GET", `${ev.uri}/invitees?count=20`)).collection || [];
        for (const inv of invitees.filter((i) => i.status === "active")) {
          if (await env.HANDOFF_KV.get(`cal:bk:${await hash(inv.uri)}`)) { row.skipped.push(`${inv.email}: already posted`); continue; }
          if (opts.dry) { row.posted.push(`${inv.email} · ${ev.name} · ${ev.start_time} (would post)`); continue; }
          await onBooked(env, deps, a.key, { ...inv, scheduled_event: ev });
          row.posted.push(`${inv.email} · ${ev.name} · ${ev.start_time}`);
        }
      }
    } catch (err) {
      row.error = err.message;
    }
    out.push(row);
  }
  return out;
}

/* ---------- manual links ---------- */

// /calendly/setup?key=K[&dry=1][&reset=1]   register (or check) the webhooks on both accounts
// /calendly/test?key=K                       post a sample booking card to #bookings (fake data, nothing else changes)
// /calendly/backfill?key=K[&hours=48][&dry=1]  post upcoming bookings made in the last N hours that were missed
export async function handleCalendlyRoute(env, url, deps) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  try {
    if (url.pathname.endsWith("/setup")) {
      return Response.json(await setupWebhooks(env, { dry: url.searchParams.get("dry") === "1", reset: url.searchParams.get("reset") === "1" }));
    }
    if (url.pathname.endsWith("/backfill")) {
      return Response.json(await backfillBookings(env, deps, { hours: url.searchParams.get("hours"), dry: url.searchParams.get("dry") === "1" }));
    }
    if (url.pathname.endsWith("/test")) {
      const start = new Date(Date.now() + 2 * 86400e3).toISOString();
      const b = {
        name: "TEST Lead (sample)", email: "test@example.com", timezone: "America/New_York", start,
        end: new Date(Date.parse(start) + 30 * 60e3).toISOString(), account: "asie", account_label: ACCOUNTS.asie.label,
        event_name: "Strategy call", host: "AI Search Engineers", answers: [{ question: "What would you like to discuss?", answer: "Podcast placements for our firm" }],
        source: { kind: "instantly", campaign: "Finance Campaign 11/19/26", brand: "AI Search Engineers", pitch: "Podcast guest features", their_last: { text: "Sounds interesting, how does it work?" }, sequence: { step: 2 } },
      };
      const msg = await deps.slackPost(env, channelOf(env), { text: "TEST booking card", blocks: [deps.section("*TEST* (sample data, not a real booking)"), ...bookingBlocks(b, deps)] });
      return Response.json({ posted: true, channel: msg.channel });
    }
    return new Response("Not found", { status: 404 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}