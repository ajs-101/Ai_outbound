// Self-learning feedback loop: the team's edits teach the drafts.
//
// 1. CAPTURE  Every Edit-then-send, Write reply and Reject on a card (email replies, LinkedIn replies,
//             follow-ups) is saved: AI draft, what was sent, a word-level diff, campaign / brand / intent.
//             Stored in Cloudflare D1 (binding LEARNING_DB, tables feedback / proposals / rules, see
//             migrations/0001_learning.sql). Without that binding it falls back to KV (fb:, lp:, learn:rules).
//             Feedback is kept 12 months.
// 2. REVIEW   Every Monday (after the weekly report) Claude reads the week's edits and proposes rules for
//             patterns seen in at least LEARNING_MIN_EVIDENCE edits (default 3). Each proposal is posted to
//             #outbound-edits with Approve / Edit / Reject. Nothing changes until a person approves.
// 3. APPLY    Approved rules live in KV  learn:rules  and are added to the drafting instructions, scoped by
//             channel / brand / intent. They never override the hard rules (pricing, facts, shows, stop
//             requests, brand). /learning/rules lists them and turns any of them off.

const DAY = 86400e3;
const FB_TTL = 365 * 24 * 3600;
const PROPOSAL_TTL = 60 * 24 * 3600;
const MAX_RULES = 20;
const MAX_PROPOSALS = 5;
const CLAUDE_URL = "https://api.anthropic.com/v1/messages";

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const cfg = (env) => ({
  on: env.LEARNING_ENABLED !== "false",
  minEvidence: Math.max(2, Number(env.LEARNING_MIN_EVIDENCE) || 3),
  minEdits: Math.max(1, Number(env.LEARNING_MIN_EDITS) || 5),
  channel: env.SLACK_EDITS_CHANNEL || env.SLACK_REPLIES_CHANNEL,
});

/* ---------- diff ---------- */

const redact = (s) => String(s || "")
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
  .replace(/\+?\d[\d\s().-]{7,}\d/g, "[phone]");

const words = (s) => String(s || "").replace(/\r/g, "").split(/(\s+)/).filter((t) => t && !/^\s+$/.test(t));

// Word-level diff (LCS). Returns runs of removed and added words plus simple measures.
export function wordDiff(before, after) {
  const a = words(before).slice(0, 600);
  const b = words(after).slice(0, 600);
  const n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  const removed = [], added = [];
  let i = 0, j = 0, cr = [], ca = [];
  const flush = () => { if (cr.length) removed.push(cr.join(" ")); if (ca.length) added.push(ca.join(" ")); cr = []; ca = []; };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { flush(); i++; j++; }
    else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { ca.push(b[j]); j++; }
    else { cr.push(a[i]); i++; }
  }
  flush();
  const same = L[0][0];
  const changed = Math.max(n, m) ? 1 - same / Math.max(n, m) : 0;
  const lines = (s) => String(s || "").split("\n").map((x) => x.trim()).filter(Boolean);
  const la = lines(before), lb = lines(after);
  return {
    pct_changed: Math.round(changed * 100),
    words_before: n,
    words_after: m,
    removed: removed.map((r) => r.slice(0, 200)).slice(0, 12),
    added: added.map((r) => r.slice(0, 200)).slice(0, 12),
    greeting_changed: (la[0] || "") !== (lb[0] || ""),
    signoff_changed: (la.at(-1) || "") !== (lb.at(-1) || ""),
    link_changed: (String(before).match(/https?:\/\/\S+/g) || []).join() !== (String(after).match(/https?:\/\/\S+/g) || []).join(),
  };
}

/* ---------- 1. capture ---------- */

// kind: "edit" (AI draft changed, then sent) | "write" (no AI draft, a person wrote it) | "reject"
// channel: "email" | "linkedin" | "followup"
export async function recordFeedback(env, { kind, channel, rec, finalText, reason, userId }) {
  try {
    if (!cfg(env).on || !rec) return;
    const draft = String(rec.draft || "");
    const final = String(finalText || "");
    if (kind === "edit" && !draft.trim()) kind = "write";
    if (kind === "edit" && final.trim() === draft.trim()) return;
    const diff = kind === "edit" ? wordDiff(draft, final) : null;
    const now = Date.now();
    const item = {
      kind, channel,
      at: now,
      by: userId || "",
      campaign: rec.campaign_name || "",
      brand: rec.brand || "",
      brand_key: rec.brand_key || (/AI Search Engineers/i.test(rec.brand || "") ? "asie" : "tpx"),
      intent: rec.intent || "",
      step: rec.step || 0,
      lead_message: redact(rec.latest || rec.lead_last_text || "").slice(0, 800),
      ai_draft: redact(draft).slice(0, 2500),
      final: redact(final).slice(0, 2500),
      reason: String(reason || "").slice(0, 500),
      diff,
    };
    const id = `${now}:${Math.random().toString(36).slice(2, 7)}`;
    await store.putFeedback(env, id, item);
  } catch (err) {
    console.warn(`Feedback capture failed: ${err.message}`);
  }
}

/* ---------- storage: D1 when LEARNING_DB is bound, KV otherwise ---------- */

// D1 sometimes drops a query with "Network connection lost" / "object to be reset" / overloaded. Cloudflare's advice is
// to retry, so every query goes through a wrapper that retries those errors up to 4 times (0.5s, 1s, 2s, 4s).
// All our writes are INSERT OR REPLACE / UPDATE / DELETE by id, so running one twice is harmless.
const TRANSIENT_D1 = /network connection lost|connection (was )?(reset|closed)|object to be reset|storage operation exceeded|overloaded|internal error|timed? ?out|try again|D1_ERROR: (?!.*(SQLITE_CONSTRAINT|no such (table|column)|syntax))/i;
async function withRetry(fn, tries = 5) {
  let wait = 500;
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (err) {
      if (i >= tries || !TRANSIENT_D1.test(String(err?.message || err))) throw err;
      console.warn(`D1 retry ${i}/${tries - 1}: ${err.message}`);
      await new Promise((r) => setTimeout(r, wait));
      wait *= 2;
    }
  }
}
function wrapStmt(stmt) {
  return {
    raw: stmt,
    bind: (...args) => wrapStmt(stmt.bind(...args)),
    run: () => withRetry(() => stmt.run()),
    all: () => withRetry(() => stmt.all()),
    first: (col) => withRetry(() => (col === undefined ? stmt.first() : stmt.first(col))),
  };
}
const dbCache = new WeakMap();
const db = (env) => {
  const d = env.LEARNING_DB;
  if (!d) return null;
  if (!dbCache.has(d)) dbCache.set(d, {
    prepare: (sql) => wrapStmt(d.prepare(sql)),
    batch: (stmts) => withRetry(() => d.batch(stmts.map((x) => x.raw || x))),
  });
  return dbCache.get(d);
};
const j = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };

const fromRow = (r) => ({
  id: r.id, kind: r.kind, channel: r.channel, at: r.at, by: r.by_user, campaign: r.campaign, brand: r.brand,
  brand_key: r.brand_key, intent: r.intent, step: r.step, lead_message: r.lead_message || "", ai_draft: r.ai_draft || "",
  final: r.final || "", reason: r.reason || "", diff: j(r.diff_json, null),
});
const ruleFromRow = (r) => ({ id: r.id, text: r.text, scope: j(r.scope_json, {}), approved_by: r.approved_by, approved_at: r.approved_at, evidence: r.evidence, edited: Boolean(r.edited) });
const propFromRow = (r) => r && ({
  id: r.id, rule: r.rule, why: r.why, scope: j(r.scope_json, {}), evidence_ids: j(r.evidence_json, []), replaces: r.replaces || "",
  status: r.status, created_at: r.created_at, channel: r.slack_channel, ts: r.slack_ts, decided_by: r.decided_by, decided_at: r.decided_at,
});

const store = {
  async putFeedback(env, id, x) {
    if (db(env)) {
      await db(env).prepare(`INSERT OR REPLACE INTO feedback (id, at, day, kind, channel, by_user, campaign, brand, brand_key, intent, step,
        lead_message, ai_draft, final, reason, pct_changed, diff_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)`)
        .bind(id, x.at, day(x.at), x.kind, x.channel, x.by, x.campaign, x.brand, x.brand_key, x.intent, x.step || 0,
          x.lead_message, x.ai_draft, x.final, x.reason, x.diff ? x.diff.pct_changed : null, x.diff ? JSON.stringify(x.diff) : null).run();
      return;
    }
    await env.HANDOFF_KV.put(`fb:${day(x.at)}:${id}`, JSON.stringify(x), {
      expirationTtl: FB_TTL,
      metadata: { k: x.kind, ch: x.channel, b: x.brand_key, i: String(x.intent).slice(0, 20), pc: x.diff?.pct_changed ?? -1 },
    });
  },
  async listFeedback(env, since, until = Date.now()) {
    if (db(env)) {
      const { results } = await db(env).prepare("SELECT * FROM feedback WHERE at >= ?1 AND at <= ?2 ORDER BY at").bind(since, until).all();
      return results.map(fromRow);
    }
    const out = [];
    for (let t = since - (since % DAY); t <= until; t += DAY) {
      const list = await env.HANDOFF_KV.list({ prefix: `fb:${day(t)}:` });
      for (const k of list.keys) {
        const v = await env.HANDOFF_KV.get(k.name);
        const item = j(v, null);
        if (item && item.at >= since && item.at <= until) out.push({ id: k.name.split(":").slice(2).join(":"), ...item });
      }
    }
    return out.sort((a, b) => a.at - b.at);
  },
  async feedbackSummary(env, from, to) {
    if (db(env)) {
      const r = await db(env).prepare(`SELECT
          SUM(kind = 'edit') AS edits, SUM(kind = 'write') AS writes, SUM(kind = 'reject') AS rejects,
          AVG(CASE WHEN kind = 'edit' THEN pct_changed END) AS avg_changed
        FROM feedback WHERE at >= ?1 AND at < ?2`).bind(from, to).first();
      return { edits: r?.edits || 0, writes: r?.writes || 0, rejects: r?.rejects || 0, avgChanged: Math.round(r?.avg_changed || 0) };
    }
    const rows = [];
    for (let t = from; t < to; t += DAY) {
      const list = await env.HANDOFF_KV.list({ prefix: `fb:${day(t)}:` });
      rows.push(...list.keys.map((k) => k.metadata || {}));
    }
    const edits = rows.filter((r) => r.k === "edit");
    return {
      edits: edits.length,
      writes: rows.filter((r) => r.k === "write").length,
      rejects: rows.filter((r) => r.k === "reject").length,
      avgChanged: edits.length ? Math.round(edits.reduce((s, r) => s + Math.max(0, r.pc || 0), 0) / edits.length) : 0,
    };
  },
  async getRules(env) {
    if (db(env)) {
      const { results } = await db(env).prepare("SELECT * FROM rules WHERE active = 1 ORDER BY approved_at").all();
      return { rules: results.map(ruleFromRow) };
    }
    return j(await env.HANDOFF_KV.get("learn:rules"), { version: 0, rules: [] });
  },
  async addRule(env, rule, replaces) {
    if (db(env)) {
      const stmts = [db(env).prepare(`INSERT OR REPLACE INTO rules (id, text, scope_json, approved_by, approved_at, evidence, edited, active)
        VALUES (?1,?2,?3,?4,?5,?6,?7,1)`).bind(rule.id, rule.text, JSON.stringify(rule.scope || {}), rule.approved_by, rule.approved_at, rule.evidence || 0, rule.edited ? 1 : 0)];
      if (replaces) stmts.push(db(env).prepare("UPDATE rules SET active = 0, disabled_at = ?2, disabled_by = ?3 WHERE id = ?1").bind(replaces, Date.now(), `replaced by ${rule.id}`));
      await db(env).batch(stmts);
      return;
    }
    const data = await this.getRules(env);
    data.rules = data.rules.filter((r) => r.id !== replaces).concat(rule);
    data.version = (data.version || 0) + 1;
    await env.HANDOFF_KV.put("learn:rules", JSON.stringify(data));
  },
  async disableRule(env, id, by) {
    if (db(env)) {
      const r = await db(env).prepare("UPDATE rules SET active = 0, disabled_at = ?2, disabled_by = ?3 WHERE id = ?1 AND active = 1").bind(id, Date.now(), by || "").run();
      return (r.meta?.changes || 0) > 0;
    }
    const data = await this.getRules(env);
    const before = data.rules.length;
    data.rules = data.rules.filter((r) => r.id !== id);
    if (data.rules.length === before) return false;
    data.version = (data.version || 0) + 1;
    await env.HANDOFF_KV.put("learn:rules", JSON.stringify(data));
    return true;
  },
  async getProposal(env, id) {
    if (db(env)) return propFromRow(await db(env).prepare("SELECT * FROM proposals WHERE id = ?1").bind(id).first());
    return j(await env.HANDOFF_KV.get(`lp:${id}`), null);
  },
  async putProposal(env, p) {
    if (db(env)) {
      await db(env).prepare(`INSERT OR REPLACE INTO proposals (id, created_at, status, rule, why, scope_json, evidence_json, replaces,
        slack_channel, slack_ts, decided_by, decided_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`)
        .bind(p.id, p.created_at, p.status, p.rule, p.why || "", JSON.stringify(p.scope || {}), JSON.stringify(p.evidence_ids || []), p.replaces || "",
          p.channel || null, p.ts || null, p.decided_by || null, p.decided_at || null).run();
      return;
    }
    await env.HANDOFF_KV.put(`lp:${p.id}`, JSON.stringify(p), { expirationTtl: PROPOSAL_TTL });
  },
  async prune(env) {
    if (db(env)) await db(env).prepare("DELETE FROM feedback WHERE at < ?1").bind(Date.now() - FB_TTL * 1000).run();
  },
};

async function loadFeedback(env, days) {
  return store.listFeedback(env, Date.now() - days * DAY);
}

// Summary numbers for the weekly report.
export async function feedbackStats(env, from, to) {
  const sum = await store.feedbackSummary(env, from, to);
  const rules = await loadRules(env);
  return { ...sum, activeRules: rules.rules.length };
}

/* ---------- 3. apply: active rules ---------- */

let cache = { at: 0, data: null };

async function loadRules(env, fresh = false) {
  if (!fresh && cache.data && Date.now() - cache.at < 5 * 60e3) return cache.data;
  const data = await store.getRules(env);
  cache = { at: Date.now(), data };
  return data;
}
const dropCache = () => { cache = { at: 0, data: null }; };

const fits = (rule, scope) => {
  const s = rule.scope || {};
  // Follow-ups are emails too: an email rule also applies to them.
  const ch = s.channel && s.channel !== "all" ? s.channel : "";
  if (ch && ch !== scope.channel && !(ch === "email" && scope.channel === "followup")) return false;
  if (s.brand && s.brand !== "all" && s.brand !== scope.brand) return false;
  return true;
};

// Text added to the drafting instructions. scope = { channel: "email" | "linkedin" | "followup", brand: "tpx" | "asie" }
export async function learnedRulesText(env, scope) {
  try {
    if (!cfg(env).on) return "";
    const { rules } = await loadRules(env);
    const mine = rules.filter((r) => fits(r, scope));
    if (!mine.length) return "";
    return `

TEAM STYLE RULES (learned from how our team edits drafts, approved by a person)
Follow these. If one ever conflicts with a rule above about pricing, facts, podcast shows, stop requests, honesty or the brand, the rule above wins.
${mine.map((r) => `- ${r.text}${r.scope?.intent && r.scope.intent !== "all" ? ` (only when the intent is ${r.scope.intent})` : ""}`).join("\n")}`;
  } catch (err) {
    console.warn(`Learned rules not loaded: ${err.message}`);
    return "";
  }
}

/* ---------- 2. weekly review ---------- */

const HARD_RULE_CONFLICT = /(\$\s?\d|\d+\s?(usd|dollars|k\b|per month|\/mo)|price is|guarantee|ignore (the )?(rule|guidance)|unsubscribe|remove me|invent|make up|credancy|never escalate|skip approval|without approval|send automatically)/i;

function reviewPrompt(minEvidence, existing) {
  return `You review how a sales team edits AI-written replies before sending them, and propose style rules so future drafts need fewer edits.

You get the week's feedback items. Each has: kind (edit = AI draft changed then sent; write = no usable draft, a person wrote it; reject = draft thrown away, with a reason), channel (email, linkedin, followup), brand, intent, the lead's message, the AI draft, what was sent, and a word diff.

Find patterns that repeat in AT LEAST ${minEvidence} different items. Examples of good patterns: "the team always removes the second paragraph", "they cut the opening 'Totally fair' line on soft-no replies", "LinkedIn drafts are shortened to one or two sentences", "they replace 'grab a time' with 'pick a slot'".
Ignore one-off fact fixes (a name, a date, a typo, a wrong company detail) and anything that is about a single lead.

Each rule must be:
- one or two short sentences, written as an instruction to the drafter ("Do X" / "Never Y"), at most 220 characters;
- about style, length, wording, structure or what to leave out;
- never about prices or numbers, never allowing invented facts or shows, never weakening stop / unsubscribe handling, never about skipping human approval;
- scoped: channel (email | linkedin | followup | all), brand (tpx | asie | all), intent (an intent name or all).

Existing approved rules (do not repeat them; if the week's edits show one is wrong or needs rewording, propose the corrected version and put its id in "replaces"):
${existing.length ? existing.map((r) => `${r.id}: ${r.text}`).join("\n") : "(none)"}

Return ONLY JSON:
{"proposals":[{"rule":"","scope":{"channel":"all","brand":"all","intent":"all"},"evidence_ids":["id1","id2","id3"],"why":"one line: what the team kept changing","replaces":""}],"summary":"two short lines on how drafts were edited this week"}
At most ${MAX_PROPOSALS} proposals. If no pattern reaches ${minEvidence} items, return an empty proposals array and say so in summary.`;
}

async function callClaude(env, system, user) {
  let res;
  let err = "";
  for (const wait of [0, 3000, 8000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    res = await fetch(CLAUDE_URL, {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: env.LEARNING_MODEL || env.CLAUDE_MODEL, max_tokens: 3000, system, messages: [{ role: "user", content: user }] }),
    });
    if (res.ok) break;
    err = `Claude ${res.status}: ${(await res.text()).slice(0, 200)}`;
    if (![408, 429, 500, 502, 503, 504, 529].includes(res.status)) break;
  }
  if (!res.ok) throw new Error(err);
  const data = await res.json();
  const text = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  return parseJsonAnswer(text);
}

const itemForReview = (x) => ({
  id: x.id, kind: x.kind, channel: x.channel, brand: x.brand_key, intent: x.intent, step: x.step || undefined,
  lead_message: x.lead_message.slice(0, 400),
  ai_draft: x.ai_draft.slice(0, 1200),
  sent: x.final.slice(0, 1200),
  reason: x.reason || undefined,
  diff: x.diff ? { pct_changed: x.diff.pct_changed, removed: x.diff.removed, added: x.diff.added } : undefined,
});

function proposalBlocks(p, items, deps, status) {
  const { section, esc, quote } = deps;
  const sc = p.scope || {};
  const scope = [sc.channel && sc.channel !== "all" ? sc.channel : "all channels", sc.brand && sc.brand !== "all" ? sc.brand.toUpperCase() : "both brands", sc.intent && sc.intent !== "all" ? `intent ${sc.intent}` : "all intents"].join(" · ");
  const ex = p.evidence_ids.map((id) => items.find((x) => x.id === id)).filter(Boolean).slice(0, 2);
  const blocks = [
    section(`*Proposed rule* (${p.evidence_ids.length} edits · ${esc(scope)})${p.replaces ? ` · replaces \`${esc(p.replaces)}\`` : ""}\n>${esc(p.rule)}\n_${esc(p.why || "")}_`),
  ];
  for (const x of ex) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `*AI:* ${esc(x.ai_draft.replace(/\s+/g, " ").slice(0, 260))}\n*Sent:* ${esc(x.final.replace(/\s+/g, " ").slice(0, 260))}` }] });
  }
  if (status) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: status }] });
  } else {
    blocks.push({ type: "actions", elements: [
      { type: "button", style: "primary", action_id: "lr_approve", value: p.id, text: { type: "plain_text", text: "Approve rule" } },
      { type: "button", action_id: "lr_edit", value: p.id, text: { type: "plain_text", text: "Edit, then approve" } },
      { type: "button", style: "danger", action_id: "lr_reject", value: p.id, text: { type: "plain_text", text: "Reject" } },
    ] });
  }
  return blocks;
}

export async function runStyleReview(env, deps, opts = {}) {
  const c = cfg(env);
  const days = Math.min(Math.max(Number(opts.days) || 7, 1), 30);
  const items = await loadFeedback(env, days);
  const out = { enabled: c.on, days, feedback: items.length, edits: items.filter((x) => x.kind === "edit").length, proposals: [], summary: "" };
  if (!c.on) return out;
  if (items.length < c.minEdits) {
    out.summary = `Only ${items.length} edits / rejects in the last ${days} days (need ${c.minEdits}); no review this week.`;
    if (!opts.dry && !opts.quiet) await deps.slackPost(env, c.channel, { text: `Weekly style review: ${out.summary}` }).catch(() => {});
    return out;
  }
  const { rules } = await loadRules(env, true);
  const res = await callClaude(env, reviewPrompt(c.minEvidence, rules),
    `FEEDBACK ITEMS (${items.length}, last ${days} days):\n${JSON.stringify(items.map(itemForReview)).slice(0, 150000)}`);
  out.summary = String(res.summary || "").slice(0, 600);

  const ids = new Set(items.map((x) => x.id));
  for (const p of (Array.isArray(res.proposals) ? res.proposals : []).slice(0, MAX_PROPOSALS)) {
    const rule = String(p.rule || "").trim().slice(0, 240);
    const evidence = (Array.isArray(p.evidence_ids) ? p.evidence_ids : []).filter((id) => ids.has(id));
    const why = String(p.why || "").slice(0, 200);
    if (!rule || evidence.length < c.minEvidence) { out.proposals.push({ rule, dropped: `only ${evidence.length} real examples` }); continue; }
    if (HARD_RULE_CONFLICT.test(rule)) { out.proposals.push({ rule, dropped: "touches a hard rule (pricing, facts, stop requests, approval)" }); continue; }
    const sc = p.scope || {};
    const proposal = {
      id: `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
      rule, why, evidence_ids: evidence,
      scope: {
        channel: ["email", "linkedin", "followup"].includes(sc.channel) ? sc.channel : "all",
        brand: ["tpx", "asie"].includes(sc.brand) ? sc.brand : "all",
        intent: /^[A-Z_]{2,25}$/.test(String(sc.intent || "")) ? sc.intent : "all",
      },
      replaces: rules.some((r) => r.id === p.replaces) ? p.replaces : "",
      status: "proposed",
      created_at: Date.now(),
    };
    out.proposals.push(proposal);
    if (opts.dry) continue;
    await store.putProposal(env, proposal);
  }

  if (!opts.dry) {
    const real = out.proposals.filter((p) => p.id);
    await deps.slackPost(env, c.channel, {
      text: `Weekly style review: ${real.length} rule proposal${real.length === 1 ? "" : "s"}`,
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Weekly style review" } },
        deps.section(`${out.edits} edited drafts, ${items.filter((x) => x.kind === "write").length} written by hand, ${items.filter((x) => x.kind === "reject").length} rejected in the last ${days} days.\n${deps.esc(out.summary)}` +
          `\n${real.length ? `*${real.length} proposed rule${real.length === 1 ? "" : "s"}* below. Approved rules apply to the next draft; nothing changes until someone approves.` : "No new rules this week."}`),
      ],
    });
    for (const p of real) {
      const msg = await deps.slackPost(env, c.channel, { text: `Proposed rule: ${p.rule}`, blocks: proposalBlocks(p, items, deps) });
      p.channel = msg.channel; p.ts = msg.ts;
      await store.putProposal(env, p);
    }
    await store.prune(env).catch(() => {});
  }
  return out;
}

/* ---------- approve / edit / reject buttons ---------- */

async function decide(env, deps, id, userId, decision, editedText) {
  const p = await store.getProposal(env, id);
  if (!p) return "This proposal has expired.";
  if (p.status !== "proposed") return `Already ${p.status}.`;
  p.status = decision === "reject" ? "rejected" : "approved";
  p.decided_by = userId; p.decided_at = Date.now();
  if (editedText) p.rule = editedText.slice(0, 240);
  if (p.status === "approved") {
    if (HARD_RULE_CONFLICT.test(p.rule)) return "Not approved: the rule touches a hard rule (pricing, facts, stop requests or approval).";
    const data = await loadRules(env, true);
    if (data.rules.filter((r) => r.id !== p.replaces).length >= MAX_RULES) return `Not approved: ${MAX_RULES} rules are already active. Turn one off first (/learning/rules).`;
    await store.addRule(env, { id: p.id, text: p.rule, scope: p.scope, approved_by: userId, approved_at: Date.now(), evidence: p.evidence_ids.length, edited: Boolean(editedText) }, p.replaces);
    dropCache();
  }
  await store.putProposal(env, p);
  if (p.channel && p.ts) {
    const line = p.status === "approved"
      ? `Approved${editedText ? " (edited)" : ""} by <@${userId}>. Active from the next draft.${p.replaces ? ` Replaced rule ${p.replaces}.` : ""}`
      : `Rejected by <@${userId}>.`;
    await deps.slackApi(env, "chat.update", { channel: p.channel, ts: p.ts, text: line, blocks: proposalBlocks(p, [], deps, line) }).catch(() => {});
  }
  return "";
}

export async function handleLearningAction(env, ctx, deps, payload, action, userId) {
  const id = action.value;
  if (action.action_id === "lr_edit") {
    const p = await store.getProposal(env, id);
    if (!p) { ctx.waitUntil(deps.ephemeral(payload.response_url, "This proposal has expired.")); return new Response(""); }
    await deps.slackApi(env, "views.open", { trigger_id: payload.trigger_id, view: {
      type: "modal", callback_id: "lr_edit_modal", private_metadata: id,
      title: { type: "plain_text", text: "Edit rule" }, submit: { type: "plain_text", text: "Approve" }, close: { type: "plain_text", text: "Cancel" },
      blocks: [{ type: "input", block_id: "rule", label: { type: "plain_text", text: "Rule (one or two sentences)" },
        element: { type: "plain_text_input", action_id: "text", multiline: true, max_length: 240, initial_value: p.rule } }],
    } });
    return new Response("");
  }
  ctx.waitUntil((async () => {
    const msg = await decide(env, deps, id, userId, action.action_id === "lr_reject" ? "reject" : "approve");
    if (msg) await deps.ephemeral(payload.response_url, msg);
  })());
  return new Response("");
}

export async function handleLearningView(env, ctx, deps, payload, userId) {
  const view = payload.view || {};
  const text = String(view.state?.values?.rule?.text?.value || "").trim();
  if (!text) return Response.json({ response_action: "errors", errors: { rule: "The rule cannot be empty." } });
  if (HARD_RULE_CONFLICT.test(text)) return Response.json({ response_action: "errors", errors: { rule: "Rules can't touch pricing, facts, stop requests or approval." } });
  const msg = await decide(env, deps, view.private_metadata, userId, "approve", text);
  if (msg) return Response.json({ response_action: "errors", errors: { rule: msg } });
  return Response.json({ response_action: "clear" });
}

/* ---------- manual links ---------- */

// /learning/rules?key=K                 active rules (JSON)
// /learning/rules?key=K&disable=<id>    turn one rule off
// /learning/review?key=K[&dry=1][&days=7]   run the weekly review now
// /learning/feedback?key=K[&days=7]     captured edits (summary)
// /learning/migrate?key=K               one-time copy of KV learning data (fb:, learn:rules, lp:) into D1
export async function handleLearningRoute(env, url, deps) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  try {
    if (url.pathname.endsWith("/rules")) {
      const off = url.searchParams.get("disable");
      if (off) {
        if (!(await store.disableRule(env, off, "link"))) return Response.json({ error: `No active rule ${off}` }, { status: 404 });
        dropCache();
        return Response.json({ disabled: off, active: (await loadRules(env, true)).rules });
      }
      return Response.json({ storage: db(env) ? "d1" : "kv", ...(await loadRules(env, true)) });
    }
    if (url.pathname.endsWith("/migrate")) {
      if (!db(env)) return Response.json({ error: "LEARNING_DB (D1) is not bound; nothing to migrate to." }, { status: 400 });
      const out = { feedback: 0, rules: 0, proposals: 0 };
      let cursor;
      do {
        const page = await env.HANDOFF_KV.list({ prefix: "fb:", cursor });
        for (const k of page.keys) {
          const item = j(await env.HANDOFF_KV.get(k.name), null);
          if (item) { await store.putFeedback(env, k.name.split(":").slice(2).join(":"), item); out.feedback++; }
        }
        cursor = page.list_complete ? null : page.cursor;
      } while (cursor);
      for (const r of j(await env.HANDOFF_KV.get("learn:rules"), { rules: [] }).rules) { await store.addRule(env, r, ""); out.rules++; }
      const props = await env.HANDOFF_KV.list({ prefix: "lp:" });
      for (const k of props.keys) {
        const pr = j(await env.HANDOFF_KV.get(k.name), null);
        if (pr) { await store.putProposal(env, pr); out.proposals++; }
      }
      dropCache();
      return Response.json({ migrated: out });
    }
    if (url.pathname.endsWith("/review")) {
      return Response.json(await runStyleReview(env, deps, { dry: url.searchParams.get("dry") === "1", days: url.searchParams.get("days") }));
    }
    if (url.pathname.endsWith("/feedback")) {
      const items = await loadFeedback(env, Math.min(Number(url.searchParams.get("days")) || 7, 30));
      return Response.json(items.map((x) => ({ id: x.id, at: new Date(x.at).toISOString(), kind: x.kind, channel: x.channel, brand: x.brand_key, intent: x.intent,
        changed: x.diff ? `${x.diff.pct_changed}%` : "", removed: x.diff?.removed?.slice(0, 3), added: x.diff?.added?.slice(0, 3), reason: x.reason || undefined })));
    }
    return new Response("Not found", { status: 404 });
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

// The JSON object inside a model answer (tolerates ```json fences or a sentence around it).
function parseJsonAnswer(text) {
  const t = String(text || "").replace(/```(?:json)?/gi, "");
  const start = t.indexOf("{"), end = t.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error(`Claude did not return JSON (answer started: ${JSON.stringify(t.slice(0, 120))})`);
  return JSON.parse(t.slice(start, end + 1));
}