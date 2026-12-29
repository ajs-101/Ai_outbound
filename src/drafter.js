import { buildSystemPrompt, cleanCalendlyLinks, calendlyFor, guidanceForPlaybook, BRAND_LIST } from "./prompt.js";
import { learnedRulesText, activeRules } from "./learning.js";
import { cleanStyle, styleIssues } from "./followups.js";
import { listKnowledge } from "./coach.js";

const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
const DRF_TTL = 3 * 24 * 3600;

const COPY_RULES = [
  "No colons anywhere in the text.",
  "No dashes of any kind (hyphen, en dash, em dash), not even inside words. Write follow up, one time, no pressure.",
  "No emojis, no quotation marks, no exclamation marks, no bullet points, no bold.",
  "No corporate jargon (leverage, synergy, solutions, touch base, circle back, reach out, streamline, robust, game changer).",
  "Short. Match the length of their message. Max 4 short sentences, then the sender's first name in lowercase.",
  "End with one clear, easy question or one ask (the call link or the free audit, never both).",
  "Never quote prices or guarantee results. Never invent clients, numbers, shows or results.",
];

const TWEAKS = {
  dr_short: "Make it shorter. Two or three short lines at most.",
  dr_friendly: "Make it warmer and more friendly, like a person who is happy they wrote back.",
  dr_direct: "Make it more direct. Get to the ask faster.",
  dr_again: "Write a different version with a different opening line.",
};

export async function writeDraft(env, req) {
  const brand = BRAND_LIST[req.brand] ? { key: req.brand, ...BRAND_LIST[req.brand] } : { key: "tpx", ...BRAND_LIST.tpx };
  const calendly = calendlyFor(env);
  const learned = await learnedRulesText(env, { channel: "email", brand: brand.key });
  const system = buildSystemPrompt(env, calendly, brand) + learned + `

MANUAL DRAFT (a teammate pasted this email into Slack and will copy your draft by hand)
Copy rules (Aman's rules, these always win):
${COPY_RULES.map((r) => `- ${r}`).join("\n")}
Write the booking link as the plain URL, not a markdown link, because it will be pasted into an email by hand.
action is DRAFT unless the email clearly needs no reply. "podcasts" is always [].`;
  const user = `Sender first name (sign off with this, lowercase): ${req.sender || "team"}
${req.note ? `What the teammate wants: ${req.note}\n` : ""}${req.history?.length ? `Earlier versions (write something better, keep what worked):\n${req.history.slice(-2).map((h, i) => `V${i + 1}: ${h}`).join("\n")}\n` : ""}${req.tweak ? `Change requested: ${req.tweak}\n` : ""}
THE EMAIL WE ARE REPLYING TO (may include the earlier thread):
${String(req.email).slice(0, 8000)}`;
  const body = JSON.stringify({ model: env.CLAUDE_MODEL, max_tokens: 1500, system, messages: [{ role: "user", content: user }] });
  let res;
  for (const wait of [0, 2000, 5000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    res = await fetch(CLAUDE_URL, { method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body });
    if (res.ok || ![403, 408, 429, 500, 502, 503, 504, 529].includes(res.status)) break;
  }
  if (!res.ok) throw new Error(`Claude ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const text = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("").replace(/```(?:json)?/gi, "");
  let obj = null;
  try { obj = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)); } catch { obj = null; }

  const raw = obj ? String(obj.draft || "") : text.trim();
  const draft = cleanStyle(cleanCalendlyLinks(raw.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$2")));
  return {
    brand: brand.team,
    intent: obj?.intent || "",
    draft,
    note: String(obj?.note_for_human || obj?.escalation_reason || ""),
    noReply: obj?.action === "NO_REPLY" && !draft,
    warnings: styleIssues(draft),
  };
}

function resultBlocks(req, out, deps) {
  const { section, esc } = deps;
  const blocks = [
    section(`*Draft reply* · writing as *${esc(out.brand)}*${out.intent ? ` · intent ${esc(out.intent)}` : ""}${req.note ? `\n_You asked: ${esc(req.note).slice(0, 200)}_` : ""}`),
    { type: "context", elements: [{ type: "mrkdwn", text: `Their email: ${esc(String(req.email).replace(/\s+/g, " ").slice(0, 280))}${String(req.email).length > 280 ? "..." : ""}` }] },
    section(out.noReply ? "*No reply needed.* " + esc(out.note) : "```" + String(out.draft).replace(/```/g, "'''").slice(0, 2800) + "```"),
  ];
  const ctx = [];
  if (out.note && !out.noReply) ctx.push(`Note: ${esc(out.note)}`);
  for (const w of out.warnings || []) ctx.push(`⚠ ${esc(w)}`);
  ctx.push("Nothing was sent. Copy the draft into Unibox, Gmail or LinkedIn.");
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: ctx.join("\n").slice(0, 2900) }] });
  const b = (id, text) => ({ type: "button", action_id: id, value: req.id, text: { type: "plain_text", text } });
  blocks.push({ type: "actions", elements: [b("dr_short", "Shorter"), b("dr_friendly", "Friendlier"), b("dr_direct", "More direct"), b("dr_again", "New version"), b("dr_change", "Change...")] });
  return blocks;
}

async function runAndShow(env, deps, req, existing) {
  let out;
  try { out = await writeDraft(env, req); }
  catch (err) { out = { brand: req.brand.toUpperCase(), draft: `Could not write the draft: ${err.message}`, warnings: [], note: "" }; }
  if (out.draft && !out.noReply) req.history = [...(req.history || []), out.draft].slice(-3);
  req.tweak = "";
  await env.HANDOFF_KV.put(`drf:${req.id}`, JSON.stringify(req), { expirationTtl: DRF_TTL });
  const msg = { text: `Draft reply: ${String(out.draft).slice(0, 100)}`, blocks: resultBlocks(req, out, deps), unfurl_links: false };
  if (existing?.channel && existing?.ts) {
    await deps.slackApi(env, "chat.update", { channel: existing.channel, ts: existing.ts, ...msg });
  } else {
    const posted = await deps.slackPost(env, req.user, msg);
    req.channel = posted.channel; req.ts = posted.ts;
    await env.HANDOFF_KV.put(`drf:${req.id}`, JSON.stringify(req), { expirationTtl: DRF_TTL });
  }
}

const pt = (t) => ({ type: "plain_text", text: String(t).slice(0, 75) });

function draftModal(prefill = {}, meta = "") {
  const brandOpt = (v, t) => ({ text: pt(t), value: v });
  return {
    type: "modal", callback_id: "dr_modal", private_metadata: meta,
    title: pt("Write a reply"), submit: pt("Write draft"), close: pt("Cancel"),
    blocks: [
      { type: "input", block_id: "email", label: pt("Paste the client's email"),
        element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 3000, initial_value: String(prefill.email || "").slice(0, 3000) } },
      { type: "input", block_id: "brand", label: pt("Write as"),
        element: { type: "static_select", action_id: "v", initial_option: prefill.brand === "asie" ? brandOpt("asie", "AI Search Engineers (ASIE)") : brandOpt("tpx", "Trustpoint Xposure (TPX)"),
          options: [brandOpt("tpx", "Trustpoint Xposure (TPX)"), brandOpt("asie", "AI Search Engineers (ASIE)")] } },
      { type: "input", block_id: "sender", optional: true, label: pt("Sign off as (first name)"),
        element: { type: "plain_text_input", action_id: "v", max_length: 40, ...(prefill.sender ? { initial_value: prefill.sender } : {}), placeholder: pt("ava") } },
      { type: "input", block_id: "note", optional: true, label: pt("Anything specific? (optional)"),
        element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 500, ...(prefill.note ? { initial_value: prefill.note } : {}), placeholder: pt("e.g. answer the price question, push for a call") } },
    ],
  };
}

export async function handleDraftCommand(env, ctx, deps, form, userId) {
  await deps.slackApi(env, "views.open", { trigger_id: form.get("trigger_id"), view: draftModal({ email: form.get("text") || "" }) });
  return new Response("");
}

export async function handleDraftView(env, ctx, deps, payload, userId) {
  const v = payload.view?.state?.values || {};
  const email = String(v.email?.v?.value || "").trim();
  if (email.length < 5) return Response.json({ response_action: "errors", errors: { email: "Paste the email you want to reply to." } });
  const prevId = payload.view?.private_metadata || "";
  let req;
  if (prevId) req = JSON.parse((await env.HANDOFF_KV.get(`drf:${prevId}`)) || "null");
  req = {
    ...(req || {}),
    id: req?.id || `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    user: userId,
    email,
    brand: v.brand?.v?.selected_option?.value || "tpx",
    sender: String(v.sender?.v?.value || "").trim().split(/\s+/)[0].toLowerCase() || "",
    note: String(v.note?.v?.value || "").trim(),
  };
  ctx.waitUntil(runAndShow(env, deps, req, prevId ? { channel: req.channel, ts: req.ts } : null).catch((e) => console.error(`Draft failed: ${e.message}`)));
  return Response.json({ response_action: "clear" });
}

export async function handleDraftAction(env, ctx, deps, payload, action, userId) {
  const req = JSON.parse((await env.HANDOFF_KV.get(`drf:${action.value}`)) || "null");
  if (!req) { ctx.waitUntil(deps.ephemeral(payload.response_url, "This draft is older than 3 days. Run /draft again.")); return new Response(""); }
  if (action.action_id === "dr_change") {
    await deps.slackApi(env, "views.open", { trigger_id: payload.trigger_id, view: draftModal(req, req.id) });
    return new Response("");
  }
  req.tweak = TWEAKS[action.action_id] || "";
  const where = { channel: payload.channel?.id || req.channel, ts: payload.message?.ts || req.ts };
  ctx.waitUntil(runAndShow(env, deps, req, where).catch((e) => console.error(`Redraft failed: ${e.message}`)));
  return new Response("");
}

export async function handlePlaybookExport(env, url) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  const today = new Date().toISOString().slice(0, 10);
  return new Response(await buildPlaybook(env), { headers: { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="TPX-Playbook-${today}.md"` } });
}

export async function buildPlaybook(env) {
  const rules = await activeRules(env).catch(() => []);
  const videos = await listKnowledge(env, { limit: 60 }).catch(() => []);
  let calMap = {};
  try { calMap = JSON.parse(env.CALENDLY_MAP || "{}"); } catch {  }
  const today = new Date().toISOString().slice(0, 10);
  const team = rules.filter((r) => !r.scope?.src);
  const tips = rules.filter((r) => r.scope?.src);
  const line = (r) => `- ${r.text}${r.scope?.channel && r.scope.channel !== "all" ? ` (${r.scope.channel})` : ""}${r.scope?.brand && r.scope.brand !== "all" ? ` (${r.scope.brand.toUpperCase()} only)` : ""}`;
  const md = `# TPX Playbook (exported ${today})

Use this file in the Claude Project "TPX Reply Writer". Re-download it every week:
${(env.PUBLIC_URL || "https://tpx-handoff.tpx-outbound.workers.dev").replace(/\/$/, "")}/learning/export?key=...

## How to use this playbook
When I paste an email from a client or lead, write the reply I should send. Follow every rule below. If the email
needs a human decision (angry, legal, pricing details, a complaint), say so instead of drafting. Give me only the
reply text, ready to copy, then one short line on anything I should check.

## Copy rules (always win)
${COPY_RULES.map((r) => `- ${r}`).join("\n")}

## Brands
${Object.entries(BRAND_LIST).map(([k, b]) => `- **${b.name}** (${k.toUpperCase()}): ${b.about}`).join("\n")}

## Booking links
- Default: ${env.CALENDLY_URL || "not set"}
${Object.entries(calMap).map(([k, v]) => `- Campaign "${k}": ${v}`).join("\n")}
Paste the link as a plain URL. Never add anything after it.

## Reply guidance
${guidanceForPlaybook(env)}

## Team rules (learned from our edits, approved by the team)
${team.length ? team.map(line).join("\n") : "- None yet."}

## Approved sales tips (from videos, approved by the team)
${tips.length ? tips.map((r) => `${line(r)} [${r.scope.src.creator}: ${r.scope.src.title}]`).join("\n") : "- None yet."}

## Video library (sales and email videos we learned from)
${videos.length ? videos.map((v) => `### ${v.creator} · ${v.title}\n${v.url}\n${v.summary}\n${(v.tips || []).map((t) => `- ${t.rule}`).join("\n")}`).join("\n\n") : "No videos yet."}
`;
  return md;
}