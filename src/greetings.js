const INSTANTLY = "https://api.instantly.ai/api/v2";

const gapMs = (env) => {
  const h = Number(env?.GREETING_GAP_HOURS || 0);
  return h > 0 ? h * 3600e3 : Infinity;
};

export function decideGreet(messages, latestAt, gap, latestText = "") {
  const list = (messages || []).filter((m) => m && m.text !== undefined);
  const timed = list.some((m) => m.at);
  let prior;
  if (timed && latestAt) {
    prior = list.filter((m) => m.at && m.at < latestAt - 1000).sort((a, b) => a.at - b.at);
  } else {
    let idx = list.length;
    for (let i = list.length - 1; i >= 0; i--) {
      if (!list[i].from_us && (!latestText || String(list[i].text).trim() === String(latestText).trim())) { idx = i; break; }
    }
    prior = list.slice(0, idx);
  }
  const firstLead = prior.findIndex((m) => !m.from_us && !m.auto);
  if (firstLead === -1) return { greet: true, why: "first reply to them" };
  const oursAfter = prior.slice(firstLead + 1).filter((m) => m.from_us);
  if (!oursAfter.length) return { greet: true, why: "first reply to them" };
  const prev = oursAfter[oursAfter.length - 1];
  if (gap !== Infinity && timed && latestAt && prev?.at && latestAt - prev.at >= gap) return { greet: true, why: "new day in the conversation" };
  return { greet: false, why: "ongoing back and forth" };
}

export async function emailGreet(env, event) {
  const lead = String(event.lead_email || "").toLowerCase();
  try {
    const headers = { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` };
    let threadId = event.thread_id || "";
    if (!threadId && event.email_id) {
      const r1 = await fetch(`${INSTANTLY}/emails/${event.email_id}`, { headers });
      if (r1.ok) threadId = (await r1.json()).thread_id || "";
    }
    if (!threadId) throw new Error("no thread id");
    const qs = new URLSearchParams({ search: `thread:${threadId}`, limit: "50", sort_order: "desc" });
    const r2 = await fetch(`${INSTANTLY}/emails?${qs}`, { headers });
    if (!r2.ok) throw new Error(`Instantly list emails ${r2.status}`);
    const items = ((await r2.json()).items || []).filter((e) => e.thread_id === threadId);
    const at = (e) => Date.parse(e.timestamp_email || e.timestamp_created || "") || 0;
    const msgs = items.map((e) => ({ id: e.id, from_us: e.ue_type !== 2, auto: Boolean(e.is_auto_reply), at: at(e), text: "" }));
    const latest = msgs.find((m) => m.id === event.email_id);
    const latestAt = latest?.at || Date.parse(event.timestamp || "") || Date.now();
    return decideGreet(msgs, latestAt, gapMs(env));
  } catch (err) {
    const last = Number(await env.HANDOFF_KV.get(`greet:email:${lead}`).catch(() => null)) || 0;
    if (!last) return { greet: true, why: `first reply (thread not loaded: ${err.message})` };
    return Date.now() - last >= gapMs(env) ? { greet: true, why: "new day in the conversation" } : { greet: false, why: "ongoing back and forth" };
  }
}

export async function linkedinGreet(env, ev, history) {
  if (history?.length) {
    const mine = history.filter((m) => !m.from_us && m.at);
    const same = mine.filter((m) => String(m.text).trim() === String(ev.text || "").trim());
    const latestAt = (same[same.length - 1] || mine[mine.length - 1])?.at || Number(ev.created_at) || Date.parse(ev.created_at || "") || 0;
    return decideGreet(history, latestAt, gapMs(env), ev.text);
  }
  const last = Number(await env.HANDOFF_KV.get(`greet:li:${String(ev.conversation_urn || "").toLowerCase()}`).catch(() => null)) || 0;
  if (!last) return { greet: true, why: "first reply to them" };
  return Date.now() - last >= gapMs(env) ? { greet: true, why: "new day in the conversation" } : { greet: false, why: "ongoing back and forth" };
}

export async function markSent(env, kind, key) {
  if (!key) return;
  await env.HANDOFF_KV.put(`greet:${kind}:${String(key).toLowerCase()}`, String(Date.now()), { expirationTtl: 30 * 86400 }).catch(() => {});
}

export function cleanFirstName(name) {
  const n = String(name || "").trim().split(/\s+/)[0] || "";
  if (!/^[\p{L}][\p{L}'.-]{1,}$/u.test(n)) return "";
  return n.charAt(0).toUpperCase() + n.slice(1).toLowerCase();
}

export function greetingLine(plan, firstName) {
  const n = cleanFirstName(firstName);
  return plan.greet
    ? `\n\nGREETING: This is ${plan.why}. Start with "Hi${n ? ` ${n}` : ""}," on the first line, then go straight into the point. Do not use their name anywhere else.`
    : `\n\nGREETING: This is an ${plan.why}. Do NOT start with Hi, Hey, Hello or their name, and do not use their name anywhere. Start straight with the point, like the next message in a chat.`;
}

const GREET_RE = /^\s*(?:[Hh]i|[Hh]ey|[Hh]ello|[Hh]iya|[Hh]eya|[Dd]ear|[Hh]owdy)\b(?:\s+there)?(?:\s+[A-Z][\p{L}'.-]*){0,2}\s*(?:[,.!:]|\n|$)\s*/u;
const FILLER_RE = /^\s*(?:ha|haha+|hah|heh|hehe|lol|lmao|ah|aha|oh|ooh|wow|yeah so|so yeah|fair enough|totally fair|fair point|fair call out|love that|love this|great question|good question|great point|good point|makes sense|got it)\b[\s,.!]*(?:(?:though|but|and)\b\s*)?/i;

function capFirst(s) {
  return s.replace(/^(\s*)([a-z])/, (m, sp, c) => sp + c.toUpperCase());
}

export function applyGreeting(text, plan, firstName, channel = "email") {
  let t = String(text || "").replace(/^\s+/, "");
  if (!t) return t;
  for (let i = 0; i < 5; i++) {
    const before = t;
    t = t.replace(GREET_RE, "").replace(FILLER_RE, "");
    if (t === before) break;
  }
  const n = cleanFirstName(firstName);
  if (n) {
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    t = t.replace(new RegExp(`^${esc}\\s*[,.]\\s*`, "i"), "");
    t = t.replace(new RegExp(`,\\s*${esc}(?=[.?!,])`, "gi"), "");
  }
  t = capFirst(t.replace(/^\s+/, ""));
  if (!plan?.greet) return t;
  const hi = `Hi${n ? ` ${n}` : ""},`;
  return channel === "linkedin" ? `${hi}\n${t}` : `${hi}\n\n${t}`;
}

const TELLS = [
  "fair enough", "totally fair", "fair call out", "my bad", "lol", "kinda", "honestly", "to be honest", "love that",
  "great question", "good question", "great point", "i hope this", "hope you're well", "hope you are well",
  "we're not a", "we are not a", "not just", "not only", "rather than", "delve", "crucial", "showcase", "foster",
  "resonate", "pivotal", "robust", "tapestry", "testament", "underscore", "meticulous", "intricate", "vibrant",
  "enhance", "garner", "bolster", "landscape", "align with", "deep dive", "serves as", "stands as", "boasts",
  "game changer", "groundbreaking", "renowned", "feel free", "let me know if", "i hope this helps", "certainly",
  "additionally", "rest assured", "any inconvenience",
];

export function humanIssues(text) {
  const low = ` ${String(text || "").toLowerCase()} `;
  const hits = TELLS.filter((w) => new RegExp(`[^a-z]${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^a-z]`).test(low));
  return hits.length ? [`sounds scripted: ${hits.join(", ")}`] : [];
}