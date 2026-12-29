import { buildSystemPrompt, buildLinkedinPrompt, cleanCalendlyLinks, calendlyFor, brandFor, brandByKey } from "./prompt.js";
export { PodpitchAuth } from "./podpitch-auth.js";
export { DraftStore } from "./draft-store.js";
import { isPodcastThread, findPodcastCandidates, addListenLinks } from "./podpitch.js";
import { researchLead, shouldResearch } from "./research.js";
import { runPodpitchUpdates, runPodpitchDigest, runPodpitchTest } from "./podpitch-updates.js";
import { runWeeklyReport, logDraft, logHandoff, logPodpitch, handleReportPage } from "./weekly-report.js";
import { handleCalendlyWebhook, handleCalendlyRoute, preCallBriefs } from "./calendly.js";
import { stopSequenceFor, sequenceInfo, cleanStyle, styleIssues } from "./followups.js";
import { handleMcp } from "./mcp.js";
import { emailGreet, greetingLine, applyGreeting, humanIssues, markSent } from "./greeting.js";
import { runDailyReport, handleDailyReportRoute } from "./daily-report.js";
import { handleDraftCommand, handleDraftView, handleDraftAction, handlePlaybookExport } from "./drafter.js";
import { runCoach, processCoachItem, handleCoachCommand, handleCoachRoute } from "./coach.js";
import { startSequence, stopOnLeadReply, runFollowups, followupReminders, handleFollowupAction, handleFollowupView, handleFollowupRoute } from "./followups.js";
import { recordFeedback, learnedRulesText, runStyleReview, handleLearningAction, handleLearningView, handleLearningRoute } from "./learning.js";
import { handleAimfoxWebhook, runLinkedin, handleLinkedinAction, handleLinkedinView, handleAimfoxLast, handleAimfoxReplay } from "./linkedin.js";

const PODPITCH_POLL_CRON = "*/15 * * * *";
const PODPITCH_DIGEST_CRON = "30 12 * * *";
const WEEKLY_REPORT_CRON = "12 4 * * 1";
const FOLLOWUP_CRON = "7 13 * * *";
const DAILY_REPORT_CRON = "7 4 * * *";

const INSTANTLY_BASE = "https://api.instantly.ai/api/v2";
const AIMFOX_BASE = "https://api.aimfox.com/api/v3";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const SLACK_API = "https://slack.com/api";

const AIMFOX_DELAY_MS = 1100;
const AIMFOX_BATCH = 25;
const PAGE_SIZE = 100;
const MAX_PER_RUN = 300;
const DRAFT_TTL_SECONDS = 7 * 24 * 3600;
const LEAD_THREAD_TTL_SECONDS = 180 * 24 * 3600;
const DRAFT_EXPIRY_MS = 48 * 3600 * 1000;
const SLACK_MAX_AGE_SECONDS = 300;
const CLAUDE_RETRY_DELAYS_MS = [2000, 5000];

export default {

  async queue(batch, env) {
    for (const msg of batch.messages) {
      const { event, colo, retriedBy, kind, id, payload } = msg.body || {};
      if (kind === "linkedin") await runLinkedin(env, liDeps(), id, payload);
      else if (kind === "coach") await processCoachItem(env, coachDeps(), msg.body.item);
      else if (event?.email_id) await runDraft(env, event, colo || "queue", retriedBy);
      msg.ack();
    }
  },

  async scheduled(event, env, ctx) {
    if (event.cron === PODPITCH_POLL_CRON) {
      ctx.waitUntil(runPodpitchUpdates(env, { slackPost }).then((r) => logPodpitch(env, "replies", r)).catch((e) => podpitchAlert(env, "updates", e)));

      ctx.waitUntil(sweepAnswered(env).catch((e) => console.error(`Answered sweep failed: ${e.message}`)));
      ctx.waitUntil(followupReminders(env, fuDeps()).catch((e) => console.error(`Follow-up reminders failed: ${e.message}`)));

      ctx.waitUntil(runFollowups(env, fuDeps(), { tick: true, discover: new Date().getUTCMinutes() < 15 }).then((r) => {
        if (r.errors?.length) console.warn(`Follow-up tick errors: ${r.errors.join("; ")}`);
      }).catch((e) => console.error(`Follow-up tick failed: ${e.message}`)));
      ctx.waitUntil(preCallBriefs(env, calDeps()).catch((e) => console.error(`Pre-call briefs failed: ${e.message}`)));

      ctx.waitUntil(runCoach(env).then((r) => { if (r.errors?.length) console.warn(`Coach errors: ${r.errors.join("; ")}`); })
        .catch((e) => console.error(`Coach check failed: ${e.message}`)));
      return;
    }
    if (event.cron === PODPITCH_DIGEST_CRON) {
      ctx.waitUntil(runPodpitchDigest(env, { slackPost }).then((r) => logPodpitch(env, "matches", r)).catch((e) => podpitchAlert(env, "digest", e)));
      return;
    }
    if (event.cron === FOLLOWUP_CRON) {
      ctx.waitUntil(runFollowups(env, fuDeps()).then((r) => {
        if (r.errors?.length) console.warn(`Follow-up batch errors: ${r.errors.join("; ")}`);
      }).catch((e) => slackPost(env, env.SLACK_ESCALATIONS_CHANNEL, { text: `Follow-up batch FAILED: ${e.message}` }).catch(() => {})));
      return;
    }
    if (event.cron === DAILY_REPORT_CRON) {
      if (new Date().getUTCDay() === 0) return;
      ctx.waitUntil(runDailyReport(env, { slackPost, esc }).catch((e) =>
        slackPost(env, env.SLACK_ESCALATIONS_CHANNEL, { text: `Daily report FAILED: ${e.message}\nRun it by hand: /report/daily?key=RUN_SECRET` }).catch(() => {})));
      return;
    }
    if (event.cron === WEEKLY_REPORT_CRON) {
      ctx.waitUntil(runWeeklyReport(env, { slackPost, esc }).catch((e) =>
        slackPost(env, env.SLACK_ESCALATIONS_CHANNEL, { text: `Weekly report FAILED: ${e.message}` }).catch(() => {})));

      ctx.waitUntil(runStyleReview(env, liDeps()).catch(async (e) => {
        if (/network|connection|reset|overloaded|timed? ?out/i.test(e.message)) {
          await new Promise((r) => setTimeout(r, 60e3));
          return runStyleReview(env, liDeps());
        }
        throw e;
      }).catch((e) =>
        slackPost(env, env.SLACK_ESCALATIONS_CHANNEL, { text: `Weekly style review FAILED: ${e.message}\nRun it by hand: /learning/review?key=RUN_SECRET` }).catch(() => {})));
      return;
    }
    ctx.waitUntil(runHandoff(env).catch((e) =>
      aimfoxPost(env, `LinkedIn handoff FAILED: ${e.message}`, [section(`*LinkedIn handoff FAILED*\n\`${esc(e.message).slice(0, 400)}\``)])));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/run") return handleRun(request, env, url);
      if (url.pathname === "/aimfox/campaigns") return handleCampaignList(env, url);
      if (url.pathname === "/podpitch/run" || url.pathname === "/podpitch/digest" || url.pathname === "/podpitch/test") return handlePodpitchRun(env, url);
      if (url.pathname === "/drafts/sweep") return handleSweepRun(env, url);
      if (url.pathname === "/report/weekly") return handleReportRun(env, url);
      if (url.pathname === "/report/daily") return handleDailyReportRoute(env, url, { slackPost, esc });
      if (url.pathname.startsWith("/r/")) return handleReportPage(env, url.pathname.slice(3));
      if (url.pathname.startsWith("/followups/")) return handleFollowupRoute(env, url, fuDeps());
      if (url.pathname.startsWith("/mcp/")) return handleMcp(request, env, url.pathname.slice(5).replace(/\/$/, ""));
      if (url.pathname === "/learning/export") return handlePlaybookExport(env, url);
      if (url.pathname.startsWith("/learning/")) return handleLearningRoute(env, url, liDeps());
      if (url.pathname.startsWith("/coach/")) return handleCoachRoute(env, url, coachDeps());
      if (url.pathname === "/slack/command" && request.method === "POST") return handleSlackCommand(request, env, ctx);
      if (url.pathname === "/calendly/webhook" && request.method === "POST") return handleCalendlyWebhook(request, env, ctx, url, calDeps());
      if (url.pathname.startsWith("/calendly/")) return handleCalendlyRoute(env, url, calDeps());
      if (url.pathname === "/aimfox/webhook" && request.method === "POST") return handleAimfoxWebhook(request, env, ctx, url, liDeps());
      if (url.pathname === "/aimfox/last") return handleAimfoxLast(env, url);
      if (url.pathname === "/aimfox/replay") return handleAimfoxReplay(env, url, liDeps());
      if (url.pathname === "/instantly/reply" && request.method === "POST") return handleInstantlyReply(request, env, ctx, url);
      if (url.pathname === "/slack/interact" && request.method === "POST") return handleSlackInteract(request, env, ctx);
      return new Response("ok");
    } catch (err) {
      console.error(err);
      return Response.json({ error: err.message }, { status: 500 });
    }
  },
};

async function handlePodpitchRun(env, url) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  const opts = { dry: url.searchParams.get("dry") === "1", sinceHours: Number(url.searchParams.get("since_hours") || 0) };
  try {
    const fn = url.pathname.endsWith("/digest") ? runPodpitchDigest
      : url.pathname.endsWith("/test") ? runPodpitchTest : runPodpitchUpdates;
    return Response.json(await fn(env, { slackPost }, opts));
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

async function podpitchAlert(env, what, err) {
  console.error(`PodPitch ${what} failed: ${err.message}`);

  const login = /login expired|invalid_grant|PODPITCH_OAUTH|\b401\b|unauthorized/i.test(err.message) &&
    !/network connection lost|timed out|fetch failed|ECONNRESET|\b5\d\d\b/i.test(err.message);
  const fails = Number((await env.HANDOFF_KV.get("pp:fails")) || 0) + 1;
  await env.HANDOFF_KV.put("pp:fails", String(fails), { expirationTtl: 24 * 3600 });
  if (!login && fails < 3) return;
  if (await env.HANDOFF_KV.get("pp:alerted")) return;
  await env.HANDOFF_KV.put("pp:alerted", "1", { expirationTtl: 6 * 3600 });
  const action = login
    ? "Action needed: run `node podpitch-login.mjs` again, then update the PODPITCH_OAUTH secret."
    : `Failed ${fails} runs in a row. It keeps retrying every 15 minutes; nothing is lost, missed replies post once PodPitch responds.`;
  await slackPost(env, env.SLACK_ESCALATIONS_CHANNEL, {
    text: `PodPitch ${what} failed: ${err.message}`,
    blocks: [section(`*PodPitch ${what} failed*\n\`${esc(err.message).slice(0, 400)}\`\n${action}`)],
  }).catch(() => {});
}

async function handleRun(request, env, url) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  try {
    return Response.json(await runHandoff(env, url.searchParams.get("dry") === "1"));
  } catch (err) {
    await aimfoxPost(env, `LinkedIn handoff FAILED: ${err.message}`, [section(`*LinkedIn handoff FAILED*\n\`${esc(err.message).slice(0, 400)}\``)]);
    return Response.json({ error: err.message }, { status: 500 });
  }
}

async function resolveCampaignMap(env) {
  const map = JSON.parse(env.CAMPAIGN_MAP || "{}");
  const pairs = [];
  const nameKeys = Object.entries(map).filter(([k]) => !/^[0-9a-f-]{36}$/i.test(k));
  for (const [k, v] of Object.entries(map)) if (/^[0-9a-f-]{36}$/i.test(k)) pairs.push([k, v, ""]);
  if (nameKeys.length) {
    const all = await listInstantlyCampaigns(env);
    for (const [words, aimfox] of nameKeys) {
      const re = new RegExp(`\\b${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      const hits = all.filter((c) => re.test(c.name) && c.status !== 0);
      if (!hits.length) pairs.push([`name:${words}`, aimfox, `No Instantly campaign name contains "${words}".`]);
      for (const c of hits) if (!pairs.some(([id]) => id === c.id)) pairs.push([c.id, aimfox, ""]);
    }
  }
  return pairs;
}

async function listInstantlyCampaigns(env) {
  const out = [];
  let after;
  for (let i = 0; i < 10; i++) {
    const qs = new URLSearchParams({ limit: "100", ...(after ? { starting_after: after } : {}) });
    const res = await fetch(`${INSTANTLY_BASE}/campaigns?${qs}`, { headers: { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` } });
    if (!res.ok) throw new Error(`Instantly campaigns list ${res.status}`);
    const data = await res.json();
    out.push(...(data.items || []).map((c) => ({ id: c.id, name: c.name || "", status: c.status })));
    after = data.next_starting_after;
    if (!after || !(data.items || []).length) break;
  }
  return out;
}

async function runHandoff(env, dryRun = false) {
  const summary = { dryRun, moved: 0, failed: 0, skippedNoLinkedIn: 0, alreadyDone: 0, campaigns: [], details: [] };
  const aimfoxNames = await aimfoxCampaignNames(env);
  const pairs = await resolveCampaignMap(env);

  for (const [instantlyCampaign, aimfoxCampaign, mapError] of pairs) {
    if (mapError) {
      summary.campaigns.push({ instantly_id: instantlyCampaign, instantly_name: instantlyCampaign.replace(/^name:/, ""), aimfox_id: aimfoxCampaign,
        aimfox_name: aimfoxNames[aimfoxCampaign] || aimfoxCampaign, moved: [], failed: [], noLinkedIn: [], alreadyDone: 0, error: mapError });
      continue;
    }
    const camp = {
      instantly_id: instantlyCampaign,
      instantly_name: await instantlyCampaignName(env, instantlyCampaign),
      aimfox_id: aimfoxCampaign,
      aimfox_name: aimfoxNames[aimfoxCampaign] || aimfoxCampaign,
      moved: [], failed: [], noLinkedIn: [], alreadyDone: 0,
    };
    summary.campaigns.push(camp);
    try {
    let cursor;
    let queue = [];
    do {
      const page = await listCompletedNoReply(env, instantlyCampaign, cursor);
      for (const lead of page.items || []) {
        if (summary.moved + queue.length >= MAX_PER_RUN) break;
        if (await env.HANDOFF_KV.get(`done:${lead.id}`)) { summary.alreadyDone++; camp.alreadyDone++; continue; }
        const p = lead.payload || {};
        const profileUrl = cleanLinkedIn(p.linkedIn || p.linkedin || p.LinkedIn);
        if (!profileUrl) {
          summary.skippedNoLinkedIn++;
          camp.noLinkedIn.push(leadLabel(lead));
          continue;
        }

        if (queue.some((q) => q.profileUrl === profileUrl) || (await env.HANDOFF_KV.get(`doneurl:${profileUrl}`))) {
          summary.alreadyDone++; camp.alreadyDone++; continue;
        }
        queue.push({ lead, profileUrl });
        if (queue.length >= AIMFOX_BATCH) {
          await flushHandoff(env, aimfoxCampaign, queue, summary, camp, dryRun);
          queue = [];
        }
      }
      cursor = page.next_starting_after;
    } while (cursor && summary.moved + queue.length < MAX_PER_RUN);
    if (queue.length) await flushHandoff(env, aimfoxCampaign, queue, summary, camp, dryRun);
    } catch (err) {

      camp.error = /Campaign not found|404/i.test(err.message)
        ? `Instantly campaign ${instantlyCampaign} not found (deleted or replaced?). Update CAMPAIGN_MAP in wrangler.jsonc.`
        : err.message.slice(0, 300);
      summary.errors = (summary.errors || 0) + 1;
    }
  }

  await postHandoffReport(env, summary);
  await logHandoff(env, summary);
  return summary;
}

const leadLabel = (lead) => {
  const p = lead.payload || {};
  const name = [lead.first_name || p.firstName, lead.last_name || p.lastName].filter(Boolean).join(" ");
  const company = lead.company_name || p.companyName || "";
  return `${name || lead.email}${company ? ` (${company})` : ""}`;
};

async function flushHandoff(env, aimfoxCampaign, batch, summary, camp, dryRun) {
  if (dryRun) {
    for (const { lead, profileUrl } of batch) camp.moved.push({ label: leadLabel(lead), email: lead.email, url: profileUrl });
    summary.moved += batch.length;
    return;
  }
  const res = await fetch(`${AIMFOX_BASE}/campaigns/${aimfoxCampaign}/targets`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.AIMFOX_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "profile_url",
      profiles: batch.map(({ lead, profileUrl }) => ({
        profile_url: profileUrl,
        custom_variables: {
          first_name: lead.first_name || lead.payload?.firstName || "",
          company: lead.company_name || lead.payload?.companyName || "",
        },
      })),
    }),
  });
  if (!res.ok) {
    const err = `Aimfox ${res.status}: ${(await res.text()).slice(0, 200)}`;
    summary.failed += batch.length;
    summary.details.push(err);
    for (const { lead } of batch) camp.failed.push(`${leadLabel(lead)}: ${err}`);
    await sleep(AIMFOX_DELAY_MS);
    return;
  }
  const data = await res.json().catch(() => ({}));
  const failedSet = new Set(
    (data.failed || []).map((f) => cleanLinkedIn(typeof f === "string" ? f : f?.profile_url || f?.profile) || String(f))
  );
  for (const { lead, profileUrl } of batch) {
    if (failedSet.has(profileUrl)) {
      summary.failed++;
      camp.failed.push(`${leadLabel(lead)}: Aimfox rejected the profile`);
      continue;
    }
    await env.HANDOFF_KV.put(`done:${lead.id}`,
      JSON.stringify({ email: lead.email, profileUrl, aimfoxCampaign, at: new Date().toISOString() }));
    await env.HANDOFF_KV.put(`doneurl:${profileUrl}`, lead.id);
    camp.moved.push({ label: leadLabel(lead), email: lead.email, url: profileUrl });
    summary.moved++;
  }
  await sleep(AIMFOX_DELAY_MS);
}

async function postHandoffReport(env, s) {
  const title = `*LinkedIn handoff${s.dryRun ? " (dry run, nothing sent to Aimfox)" : ""}*: ` +
    `${s.moved} ${s.dryRun ? "would move" : "moved"} to Aimfox · ${s.failed} failed · ${s.skippedNoLinkedIn} no LinkedIn · ${s.alreadyDone} already done`;
  const blocks = [section(title)];
  if (!s.campaigns.length) blocks.push(section("No campaigns are mapped yet. Add them to CAMPAIGN_MAP in wrangler.jsonc."));
  for (const c of s.campaigns) {
    const lines = [`*${esc(c.instantly_name)}* → Aimfox *${esc(c.aimfox_name)}*`,
      `${c.moved.length} ${s.dryRun ? "would move" : "moved"} · ${c.failed.length} failed · ${c.noLinkedIn.length} no LinkedIn · ${c.alreadyDone} already done`];
    if (c.error) lines.push(`:warning: Skipped: ${esc(c.error)}`);
    if (c.moved.length) {
      lines.push(...c.moved.slice(0, 15).map((m) => `• <${m.url}|${esc(m.label)}>`));
      if (c.moved.length > 15) lines.push(`…and ${c.moved.length - 15} more`);
    }
    if (c.failed.length) lines.push(`Failed: ${esc(c.failed.slice(0, 5).join("; "))}${c.failed.length > 5 ? ` …+${c.failed.length - 5}` : ""}`);
    if (c.noLinkedIn.length) lines.push(`No LinkedIn URL: ${esc(c.noLinkedIn.slice(0, 8).join(", "))}${c.noLinkedIn.length > 8 ? ` …+${c.noLinkedIn.length - 8}` : ""}`);
    blocks.push({ type: "divider" }, section(lines.join("\n")));
  }
  const text = title.replace(/\*/g, "");
  await aimfoxPost(env, text, blocks.slice(0, 48));
}

async function aimfoxPost(env, text, blocks) {
  if (env.SLACK_AIMFOX_CHANNEL && env.SLACK_BOT_TOKEN) {
    try {
      await slackPost(env, env.SLACK_AIMFOX_CHANNEL, { text, blocks, unfurl_links: false });
      return;
    } catch (err) {
      console.warn(`Aimfox report to Slack failed: ${err.message}`);
    }
  }
  await notify(env, text);
}

async function instantlyCampaignName(env, id) {
  try {
    const res = await fetch(`${INSTANTLY_BASE}/campaigns/${id}`, { headers: { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` } });
    if (!res.ok) return id;
    return (await res.json()).name || id;
  } catch {
    return id;
  }
}

async function listAimfoxCampaigns(env) {
  const tries = [
    { url: "https://api.aimfox.com/api/v2/campaigns", method: "GET" },
    { url: `${AIMFOX_BASE}/campaigns`, method: "GET" },
    { url: `${AIMFOX_BASE}/campaigns:search`, method: "POST", body: "{}" },
  ];
  const errors = [];
  for (const t of tries) {
    try {
      const res = await fetch(t.url, {
        method: t.method,
        headers: { Authorization: `Bearer ${env.AIMFOX_API_KEY}`, "Content-Type": "application/json" },
        ...(t.body ? { body: t.body } : {}),
      });
      if (!res.ok) { errors.push(`${t.method} ${t.url}: ${res.status}`); continue; }
      const data = await res.json();
      const list = Array.isArray(data) ? data : data.campaigns || data.data || data.items || data.results || [];
      return {
        source: `${t.method} ${t.url}`,
        campaigns: list.map((c) => ({
          id: c.id || c.campaign_id || c.uuid,
          name: c.name || c.title || "",
          state: c.state || c.status || "",
          type: c.type || "",
          targets: c.targets_count ?? c.target_count ?? c.targets ?? c.stats?.targets ?? undefined,
        })),
      };
    } catch (err) {
      errors.push(`${t.method} ${t.url}: ${err.message}`);
    }
  }
  return { campaigns: [], errors };
}

async function aimfoxCampaignNames(env) {
  const { campaigns } = await listAimfoxCampaigns(env).catch(() => ({ campaigns: [] }));
  return Object.fromEntries(campaigns.filter((c) => c.id).map((c) => [c.id, c.name]));
}

async function handleCampaignList(env, url) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  const STATUS = { 0: "draft", 1: "active", 2: "paused", 3: "completed", 4: "running subsequences" };
  const instantly = [];
  let after = null;
  for (let page = 0; page < 5; page++) {
    const qs = new URLSearchParams({ limit: "100", ...(after ? { starting_after: after } : {}) });
    const res = await fetch(`${INSTANTLY_BASE}/campaigns?${qs}`, { headers: { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` } });
    if (!res.ok) { instantly.push({ error: `Instantly ${res.status}` }); break; }
    const data = await res.json();
    for (const c of data.items || []) instantly.push({ id: c.id, name: c.name, status: STATUS[c.status] ?? c.status });
    if (!data.next_starting_after || !(data.items || []).length) break;
    after = data.next_starting_after;
  }
  const aimfox = await listAimfoxCampaigns(env);
  const map = JSON.parse(env.CAMPAIGN_MAP || "{}");
  return Response.json({ current_mapping: map, instantly_campaigns: instantly, aimfox, how_to_map: "CAMPAIGN_MAP in wrangler.jsonc: {\"<instantly id>\":\"<aimfox id>\", ...}" }, { headers: { "Content-Type": "application/json" } });
}

async function listCompletedNoReply(env, campaignId, startingAfter) {
  const body = { campaign: campaignId, filter: "FILTER_VAL_COMPLETED_NO_REPLY", limit: PAGE_SIZE };
  if (startingAfter) body.starting_after = startingAfter;
  const res = await fetch(`${INSTANTLY_BASE}/leads/list`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.INSTANTLY_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Instantly leads/list ${res.status}: ${await res.text()}`);
  return res.json();
}

function cleanLinkedIn(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw.trim());
    if (!u.hostname.endsWith("linkedin.com")) return null;
    const m = u.pathname.match(/^\/in\/([^/]+)/);
    return m ? `https://www.linkedin.com/in/${m[1]}/` : null;
  } catch {
    return null;
  }
}

async function handleInstantlyReply(request, env, ctx, url) {
  if (url.searchParams.get("key") !== env.INSTANTLY_WEBHOOK_SECRET) {
    return new Response("unauthorized", { status: 401 });
  }
  const event = await request.json().catch(() => null);
  if (!event || event.event_type !== "reply_received" || !event.email_id) {
    return new Response("ignored");
  }

  if (!(await claimDraft(env, event.email_id))) return new Response("duplicate");

  if (event.lead_email) ctx.waitUntil(stopOnLeadReply(env, fuDeps(), event.lead_email));

  const colo = request.cf?.colo || "?";

  await startDraft(env, ctx, event, colo);
  return new Response("accepted");
}

async function startDraft(env, ctx, event, colo, retriedBy) {
  if (env.REPLY_QUEUE) {
    try {
      await env.REPLY_QUEUE.send({ event, colo, retriedBy: retriedBy || null });
      return;
    } catch (err) {
      console.warn(`Queue send failed (${err.message}), drafting inline`);
    }
  }
  ctx.waitUntil(runDraft(env, event, colo, retriedBy, { inline: true }));
}

async function runDraft(env, event, colo, retriedBy, opts = {}) {
  try {
    await processReply(env, event, opts);
    await env.HANDOFF_KV.delete(`failed:${event.email_id}`);
  } catch (err) {
    console.error(`Draft failed (colo ${colo}): ${err.message}`);

    const saved = await loadDraft(env, event.email_id).catch(() => null);
    if (saved && saved.status !== "processing") {
      console.warn(`Error came after the card was posted for ${event.email_id}; card kept`);
      return;
    }
    await deleteDraft(env, event.email_id);
    await env.HANDOFF_KV.put(`failed:${event.email_id}`, JSON.stringify(event), { expirationTtl: DRAFT_TTL_SECONDS });
    await slackPost(env, env.SLACK_ESCALATIONS_CHANNEL, {
      text: `Draft FAILED for ${event.lead_email}: ${err.message}`,
      blocks: [
        section(`*Draft failed* for ${esc(event.lead_email)} (${esc(event.campaign_name || "")})${retriedBy ? ` · retry by <@${retriedBy}>` : ""}\n` +
          `\`${esc(err.message).slice(0, 300)}\`\nCloudflare location: ${esc(colo)}`),
        actionsBlock([
          { type: "button", style: "primary", action_id: "retry_draft", value: event.email_id, text: pt("Retry draft") },
          urlButton("Open in Unibox", event.unibox_url),
        ]),
      ],
    }).catch(() => {});
  }
}

async function processReply(env, event, opts = {}) {
  const latest = latestMessage(event.reply_text || event.reply_text_snippet || "");
  const senderFirst = senderFirstName(event.email_account);
  const leadName = [event.firstName, event.lastName].filter(Boolean).join(" ") || event.lead_email;

  const doResearch = env.RESEARCH_ENABLED !== "false" && !opts.inline && shouldResearch(latest);
  const [pod, research, greet] = await Promise.all([
    isPodcastThread(event) ? findPodcastCandidates(env, event, latest) : Promise.resolve(null),
    doResearch ? researchLead(env, event, latest).catch((e) => ({ error: e.message })) : Promise.resolve(null),
    emailGreet(env, event).catch((e) => ({ greet: true, why: `first reply (${e.message})` })),
  ]);
  if (pod?.error) console.warn(`PodPitch: ${pod.error}`);
  if (research?.error) console.warn(`Research: ${research.error}`);

  const ai = await draftWithClaude(env, event, latest, senderFirst, pod?.candidates || [], research, greet);
  if (ai.draft) ai.draft = applyGreeting(ai.draft, greet, event.firstName, "email");

  const podcasts = pickRealShows(ai.podcasts, pod?.candidates || []);

  if (podcasts.length) await addListenLinks(env, podcasts, pod?.session);

  if (ai.action === "DRAFT" && ai.draft && !podcasts.length) ai.draft = cleanStyle(ai.draft);
  const warnings = ai.action === "DRAFT"
    ? [...new Set([...lintDraft(ai.draft, podcasts.length), ...humanIssues(ai.draft), ...(podcasts.length ? [] : styleIssues(ai.draft).filter((w) => !/words/.test(w)))])]
    : [];
  if (ai.action === "DRAFT" && podcasts.length) {
    const missing = podcasts.filter((p) => !findShow(ai.draft, p));
    if (missing.length) warnings.push(`draft does not mention: ${missing.map((p) => p.name).join(", ")}`);
  }
  const invented = (ai.podcasts || []).map((c) => String(c?.name || "")).filter((n) => n && !podcasts.some((p) => p.name.toLowerCase() === n.toLowerCase()));
  if (ai.action === "DRAFT" && invented.length) warnings.push(`show not from PodPitch, remove it: ${invented.join(", ")}`);

  const listsShows = /(a few|some|couple of|\d)\s+(shows|podcasts)|(shows|podcasts)\s+(we'?d|we would|i'?d|to)\s+(look at|suggest|recommend|pitch)/i.test(ai.draft || "");
  if (ai.action === "DRAFT" && (invented.length || (!podcasts.length && listsShows))) {
    ai.action = "ESCALATE";
    ai.escalation_reason = `Draft named podcasts that did not come from PodPitch${pod?.error ? ` (PodPitch: ${pod.error})` : ""}. Write the reply by hand, or press Retry once PodPitch responds.`;
    ai.note_for_human = `Blocked draft: ${String(ai.draft).slice(0, 300)}`;
  }
  if (ai.action === "DRAFT" && !ai.draft.trim()) {
    ai.action = "ESCALATE";
    ai.escalation_reason = "Model returned an empty draft";
  }
  if (ai.action === "DRAFT" && ai.confidence === "low") {
    ai.action = "ESCALATE";
    ai.escalation_reason = ai.escalation_reason || "Low confidence";
  }

  const record = {
    status: ai.action === "NO_REPLY" ? "no_reply" : "pending",
    email_id: event.email_id,
    eaccount: event.email_account,
    subject: event.reply_subject || "Re:",
    lead_email: event.lead_email,
    lead_name: leadName,
    campaign_name: event.campaign_name || "",
    campaign_id: event.campaign_id || "",
    brand: brandFor(env, event).team,
    brand_key: brandFor(env, event).key,
    unibox_url: event.unibox_url || "",
    latest,
    intent: ai.intent,
    confidence: ai.confidence,
    action: ai.action,
    escalation_reason: ai.escalation_reason || "",
    note: ai.note_for_human || "",
    follow_up_date: ai.follow_up_date || "",
    draft: ai.draft || "",
    warnings,
    podcast_thread: Boolean(pod),
    podcasts,
    podcast_queries: pod?.queries || [],
    podcast_requested: pod?.requested || "",
    podcast_error: pod?.error || "",
    research: research ? {
      website: research.website || "",
      firm_summary: research.firm_summary || "",
      personal_hook: research.personal_hook || "",
      profile_note: research.profile_note || "",
      pain_points: research.pain_points || [],
      linkedin_url: research.linkedin_url || "",
      ai_visibility: research.ai_visibility || null,
      confidence: research.confidence || "",
      cached: Boolean(research.cached),
      error: research.error || "",
      site_error: research.site_error || "",
      search_error: research.search_error || "",
    } : null,
    created_at: Date.now(),
  };

  const naturalChannel = ai.action === "ESCALATE" ? env.SLACK_ESCALATIONS_CHANNEL : env.SLACK_REPLIES_CHANNEL;
  const leadKey = `lead:${String(event.lead_email || "").toLowerCase()}`;
  const existing = event.lead_email ? JSON.parse((await env.HANDOFF_KV.get(leadKey)) || "null") : null;
  const card = {
    text: `${record.action === "ESCALATE" ? "Escalation" : "Reply"} from ${leadName}`,
    blocks: cardBlocks(record),
  };

  let msg;
  let threadTs;
  if (existing?.channel && existing?.ts) {
    try {

      msg = await slackPost(env, existing.channel, { ...card, thread_ts: existing.ts, reply_broadcast: true });
      threadTs = existing.ts;
    } catch (err) {
      console.warn(`Thread post failed (${err.message}), starting a new thread`);
    }
  }
  if (!msg) {
    msg = await slackPost(env, naturalChannel, card);
    threadTs = msg.ts;
  }

  record.channel = msg.channel;
  record.ts = msg.ts;
  record.thread_ts = threadTs;
  await saveDraft(env, record);

  if (threadTs === msg.ts) {
    await env.HANDOFF_KV.put(leadKey, JSON.stringify({ channel: msg.channel, ts: msg.ts, started: Date.now() }),
      { expirationTtl: LEAD_THREAD_TTL_SECONDS });
  } else {

    await env.HANDOFF_KV.put(leadKey, JSON.stringify(existing), { expirationTtl: LEAD_THREAD_TTL_SECONDS });

    if (ai.action === "ESCALATE" && existing.channel !== env.SLACK_ESCALATIONS_CHANNEL && env.SLACK_ESCALATIONS_CHANNEL) {
      const link = await permalink(env, msg.channel, msg.ts);
      await slackPost(env, env.SLACK_ESCALATIONS_CHANNEL, {
        text: `Escalation from ${leadName}`,
        blocks: [section(`*Needs a human:* ${esc(leadName)} (${esc(record.campaign_name)}): ${esc(record.escalation_reason || "see card")}\n${link ? `<${link}|Open the conversation thread>` : "See the lead's thread in the replies channel."}`)],
      }).catch((e) => console.warn(`Escalation ping failed: ${e.message}`));
    }
  }
}

async function permalink(env, channel, ts) {
  try {
    const qs = new URLSearchParams({ channel, message_ts: ts });
    const res = await fetch(`${SLACK_API}/chat.getPermalink?${qs}`, { headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` } });
    const data = await res.json();
    return data.ok ? data.permalink : null;
  } catch {
    return null;
  }
}

function pickRealShows(chosen, candidates) {
  if (!Array.isArray(chosen) || !candidates.length) return [];
  const out = [];
  for (const c of chosen) {
    const id = String(c?.id || "");
    const name = String(c?.name || "").toLowerCase().trim();
    const match = candidates.find((s) => (id && s.id && s.id === id) || (name && s.name.toLowerCase().trim() === name));
    if (match && !out.some((o) => o.name === match.name)) {
      out.push({ id: match.id, name: match.name, url: match.url, apple: match.apple || "", spotify: match.spotify || "",
        genre: match.genre, why: String(c.why || "").slice(0, 200),
        aliases: showAliases(match.name, c.draft_name) });
    }
    if (out.length >= 3) break;
  }
  return out;
}

function showAliases(name, draftName) {
  const n = String(name || "").trim();
  const list = [String(draftName || "").trim(), n, n.split(/\s*[:|–—]\s*|\s+-\s+/)[0],
    n.replace(/\s+(podcast|show)$/i, ""), n.split(/\s+with\s+/i)[0]];
  return [...new Set(list.map((x) => x.trim()).filter((x) => x.length >= 4))].sort((a, b) => b.length - a.length);
}

function findShow(text, show) {
  const low = String(text).toLowerCase();
  for (const a of (show.aliases?.length ? show.aliases : [show.name])) {
    const i = low.indexOf(a.toLowerCase());
    if (i !== -1) return { index: i, text: String(text).slice(i, i + a.length) };
  }
  return null;
}

function candidatesText(candidates, podcastThread = false) {
  if (!candidates.length) {
    return podcastThread
      ? "\n\nPODCAST CANDIDATES: none available right now. Do NOT name any podcast or show. Offer to send a tailored shortlist and share the call link instead."
      : "";
  }
  const lines = candidates.map((s, i) =>
    `${i + 1}. id=${s.id || "none"} | ${s.name}${s.genre ? ` | genre: ${s.genre}` : ""}${s.description ? ` | ${s.description.slice(0, 220)}` : ""}`);
  return `\n\nPODCAST CANDIDATES (real shows from PodPitch; you may only name shows from this list):\n${lines.join("\n")}`;
}

function researchText(r) {
  if (!r || (!r.firm_summary && !r.personal_hook && !r.pain_points?.length)) return "";
  const pains = (r.pain_points || []).map((p, i) => `${i + 1}. ${p.pain} (seen on: ${p.source}: ${p.evidence}). Natural angle: ${p.angle}` +
    `${p.observation ? `. Direct observation (only for a soft no): ${p.observation}` : ""}`).join("\n");
  const v = r.ai_visibility || {};
  const ai = v.query && v.found === "no" && !r.search_error
    ? `\nAI search check (only for a soft no): asked "${v.query}", they did NOT come up${v.competitors?.length ? `; named instead: ${v.competitors.join(", ")}` : ""}.`
    : "";
  return `\n\nLEAD RESEARCH (from their website and public LinkedIn profile${r.confidence ? `, ${r.confidence} confidence` : ""}):\n` +
    `Firm: ${r.firm_summary || ""}\n` +
    (r.profile_note ? `Person: ${r.profile_note}\n` : "") +
    `Detail you could mention: ${r.personal_hook || "none"}\n` +
    `Likely pain points:\n${pains || "none found"}${ai}`;
}

async function draftWithClaude(env, event, latest, senderFirst, candidates = [], research = null, greet = null) {
  if (!env.CLAUDE_MODEL) throw new Error("CLAUDE_MODEL var is not set");
  const userContent =
`Draft a reply to this prospect email.

Sender first name (sign off with this, lowercase): ${senderFirst}
Sending inbox: ${event.email_account || ""}
Campaign: ${event.campaign_name || ""}
Lead: ${[event.firstName, event.lastName].filter(Boolean).join(" ")} <${event.lead_email || ""}>
Company: ${event.companyName || event.shortName || ""}
Location: ${event.location || event.City || ""}
Title: ${event.jobTitle || ""}
Headline: ${String(event.headline || "").slice(0, 300)}
Industry: ${[event.industry, event.subIndustry].filter(Boolean).join(" / ")}
Company website: ${event.companyWebsite || event.website || ""}
Company description: ${String(event.companyDescription || "").slice(0, 400)}
Subject: ${event.reply_subject || ""}

LATEST MESSAGE FROM THE PROSPECT:
${latest}

FULL THREAD (newest first, includes our earlier emails):
${(event.reply_text || "").slice(0, 6000)}${researchText(research)}${candidatesText(candidates, isPodcastThread(event))}${greet ? greetingLine(greet, event.firstName) : ""}`;

  const learned = await learnedRulesText(env, { channel: "email", brand: brandFor(env, event).key });
  const body = JSON.stringify({
    model: env.CLAUDE_MODEL,
    max_tokens: 2500,
    system: buildSystemPrompt(env, calendlyFor(env, event), brandFor(env, event)) + learned,
    messages: [{ role: "user", content: userContent }],
  });

  let res;
  let lastErr = "";
  for (let attempt = 0; attempt < CLAUDE_RETRY_DELAYS_MS.length + 1; attempt++) {
    if (attempt > 0) await sleep(CLAUDE_RETRY_DELAYS_MS[attempt - 1]);
    res = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body,
    });
    if (res.ok) break;
    lastErr = `Claude ${res.status}: ${(await res.text()).slice(0, 300)}`;
    if (![403, 408, 429, 500, 502, 503, 504, 529].includes(res.status)) break;
    console.warn(`${lastErr} (attempt ${attempt + 1})`);
  }
  if (!res.ok) throw new Error(lastErr);
  const data = await res.json();
  const text = (data.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  if (extractJson(text)) return parseModelJson(text);

  console.warn(`Draft not JSON (stop: ${data.stop_reason}); asking again`);
  const again = await fetch(ANTHROPIC_URL, {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      ...JSON.parse(body),
      messages: [
        { role: "user", content: userContent },
        { role: "assistant", content: text.trim() || "(no answer)" },
        { role: "user", content: "That was not one valid JSON object. Reply again with ONLY the JSON object described in OUTPUT FORMAT, nothing before or after it, and keep the draft short." },
      ],
    }),
  });
  if (!again.ok) throw new Error(`Claude did not return JSON (stop: ${data.stop_reason}); retry failed ${again.status}`);
  const d2 = await again.json();
  return parseModelJson((d2.content || []).filter((c) => c.type === "text").map((c) => c.text).join(""));
}

export function extractJson(text) {
  const t = String(text || "").replace(/```(?:json)?/gi, "");
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(t.slice(start, end + 1)); } catch { return null; }
}

function parseModelJson(text) {
  const obj = extractJson(text);
  if (!obj) throw new Error(`Claude did not return JSON (answer started: ${JSON.stringify(String(text).slice(0, 120))})`);
  const action = ["DRAFT", "ESCALATE", "NO_REPLY"].includes(obj.action) ? obj.action : "ESCALATE";
  return {
    intent: String(obj.intent || "OTHER"),
    confidence: ["high", "medium", "low"].includes(obj.confidence) ? obj.confidence : "low",
    action,
    escalation_reason: String(obj.escalation_reason || ""),
    draft: cleanCalendlyLinks(obj.draft || ""),
    follow_up_date: String(obj.follow_up_date || ""),
    note_for_human: String(obj.note_for_human || ""),
    podcasts: Array.isArray(obj.podcasts) ? obj.podcasts.slice(0, 3) : [],
  };
}

function latestMessage(text) {
  let src = String(text).replace(/\r/g, "");

  const inline = src.search(/\s>?\s*On\s[^\n]{0,40}\d[^\n]{0,160}?\bwrote:/);
  if (inline > 0) src = src.slice(0, inline);
  const lines = src.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*>/.test(line)) break;
    if (/^\s*On .+wrote:\s*$/i.test(line)) break;

    if (/^\s*On\s.+\d/.test(line) && /^\s*(.*\s)?wrote:\s*$/i.test(lines.slice(i + 1, i + 3).join(" "))) break;
    if (/^\s*wrote:\s*$/i.test(line)) break;
    if (/^\s*-{2,}\s*Original Message/i.test(line)) break;
    if (/^\s*From:\s.+/i.test(line) && out.length) break;
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() || String(text).slice(0, 500);
}

function senderFirstName(eaccount) {
  const local = String(eaccount || "").split("@")[0] || "";
  return local.split(/[._-]/)[0].toLowerCase() || "team";
}

const BANNED = [
  "delve", "leverage", "streamline", "robust", "seamless", "elevate", "unlock", "empower", "game-changer",
  "cutting-edge", "comprehensive", "synergy", "rest assured", "i hope this finds you well",
  "i'd be happy to assist", "thank you so much for your interest", "i wanted to reach out",
  "just circling back", "touch base", "at your earliest convenience", "guarantee",
];

function lintDraft(draft, showCount = 0) {
  const t = String(draft);
  const low = t.toLowerCase();
  const w = [];
  for (const b of BANNED) if (low.includes(b)) w.push(`contains "${b}"`);
  if (/[—–]/.test(t)) w.push("em/en dash");
  if (t.includes("!")) w.push("exclamation mark");
  if (/[$€£]\s?\d|\d+\s?(usd|dollars)\b/i.test(t)) w.push("mentions a price (we never quote numbers)");
  if (/^\s*([-*•]|\d+\.)\s/m.test(t)) w.push("bullet list");
  if (/\b(chatgpt|gemini|perplexity|ai)\b[^.]{0,40}\bwill (recommend|rank|list|name)/i.test(t)) w.push("promises AI will recommend");
  const words = (t.match(/\b\w+\b/g) || []).length;
  if (words > (showCount ? 140 : 90)) w.push(`${words} words (long)`);
  return w;
}

async function handleSlackInteract(request, env, ctx) {
  const raw = await request.text();
  if (!(await verifySlack(request, raw, env.SLACK_SIGNING_SECRET))) {
    return new Response("bad signature", { status: 401 });
  }
  const payload = JSON.parse(new URLSearchParams(raw).get("payload") || "{}");
  const userId = payload.user?.id;

  if (payload.type === "block_actions") {
    const action = payload.actions?.[0] || {};
    if (String(action.action_id).startsWith("open_")) return new Response("");

    if (String(action.action_id).startsWith("dr_")) return handleDraftAction(env, ctx, coachDeps(), payload, action, userId);

    if (!isApprover(env, userId)) {
      ctx.waitUntil(ephemeral(payload.response_url, `You are not on the approver list for outbound replies. Your Slack member ID is \`${userId}\`: add it to SLACK_APPROVERS in wrangler.jsonc (comma-separated) and deploy.`));
      return new Response("");
    }
    if (String(action.action_id).startsWith("li_")) return handleLinkedinAction(env, ctx, liDeps(), payload, action, userId);
    if (String(action.action_id).startsWith("fu_")) return handleFollowupAction(env, ctx, fuDeps(), payload, action, userId);
    if (String(action.action_id).startsWith("lr_")) return handleLearningAction(env, ctx, liDeps(), payload, action, userId);
    const emailId = action.value;

    if (action.action_id === "retry_draft") {
      const saved = await env.HANDOFF_KV.get(`failed:${emailId}`);
      if (!saved) {
        ctx.waitUntil(ephemeral(payload.response_url, "Nothing to retry (already drafted, or older than 7 days)."));
        return new Response("");
      }
      const event = JSON.parse(saved);
      await saveDraft(env, { email_id: emailId, status: "processing", created_at: Date.now() });
      ctx.waitUntil((async () => {
        await slackApi(env, "chat.update", {
          channel: payload.channel?.id, ts: payload.message?.ts,
          text: `Retrying draft for ${event.lead_email}`,
          blocks: [section(`*Retrying draft* for ${esc(event.lead_email)} (requested by <@${userId}>). The new card will appear in the usual channel.`)],
        }).catch(() => {});
        await startDraft(env, ctx, event, request.cf?.colo || "?", userId);
      })());
      return new Response("");
    }

    if (action.action_id === "approve") {
      ctx.waitUntil((async () => {
        const rec = await waitForDraft(env, emailId, 10000);
        if (!rec || rec.status === "processing") return ephemeral(payload.response_url, draftMissingText(rec));
        return sendReply(env, rec, rec.draft, userId, payload.response_url, false);
      })());
      return new Response("");
    }

    const rec = await waitForDraft(env, emailId, 1500);
    if (!rec || rec.status === "processing") {
      ctx.waitUntil(ephemeral(payload.response_url, draftMissingText(rec)));
      return new Response("");
    }

    switch (action.action_id) {

      case "edit":
      case "write":
        if (!(await guardPending(rec, payload.response_url))) return new Response("");
        await slackApi(env, "views.open", { trigger_id: payload.trigger_id, view: editModal(rec, action.action_id === "write") });
        return new Response("");

      case "reject":
        if (!(await guardPending(rec, payload.response_url))) return new Response("");
        await slackApi(env, "views.open", { trigger_id: payload.trigger_id, view: rejectModal(rec) });
        return new Response("");

      case "handled":
        if (!(await guardPending(rec, payload.response_url))) return new Response("");
        ctx.waitUntil(closeCard(env, rec, "handled", userId, `Marked handled by <@${userId}>`));
        return new Response("");
    }
    return new Response("");
  }

  if (payload.type === "view_submission") {
    const view = payload.view || {};
    const emailId = view.private_metadata;
    if (String(view.callback_id).startsWith("dr_")) return handleDraftView(env, ctx, coachDeps(), payload, userId);
    if (!isApprover(env, userId)) {
      return Response.json({ response_action: "errors", errors: { body: `You are not on the approver list (your Slack ID: ${userId}).` } });
    }
    if (String(view.callback_id).startsWith("li_")) return handleLinkedinView(env, ctx, liDeps(), payload, userId);
    if (String(view.callback_id).startsWith("fu_")) return handleFollowupView(env, ctx, fuDeps(), payload, userId);
    if (String(view.callback_id).startsWith("lr_")) return handleLearningView(env, ctx, liDeps(), payload, userId);
    const rec = await loadDraft(env, emailId);
    if (!rec || rec.status === "processing") return Response.json({ response_action: "errors", errors: { body: draftMissingText(rec) } });

    if (view.callback_id === "edit_modal") {
      const text = view.state?.values?.body?.text?.value?.trim() || "";
      if (!text) return Response.json({ response_action: "errors", errors: { body: "Reply cannot be empty." } });
      ctx.waitUntil(sendReply(env, rec, text, userId, null, true));
      return Response.json({ response_action: "clear" });
    }
    if (view.callback_id === "reject_modal") {
      const reason = view.state?.values?.reason?.text?.value?.trim() || "(no reason given)";
      ctx.waitUntil((async () => {
        await closeCard(env, rec, "rejected", userId, `Rejected by <@${userId}>: ${esc(reason)}`);
        await logEdit(env, rec, null, userId, reason);
      })());
      return Response.json({ response_action: "clear" });
    }
  }
  return new Response("");
}

async function sendReply(env, rec, rawText, userId, responseUrl, edited) {

  const text = cleanCalendlyLinks(rawText);

  const current = await loadDraft(env, rec.email_id);
  if (current && current.status === "pending" && Date.now() - current.created_at > DRAFT_EXPIRY_MS) {
    if (responseUrl) await ephemeral(responseUrl, "This draft is older than 48 hours. Reply from Unibox instead.");
    return;
  }

  const lock = await swapDraft(env, rec.email_id, "pending", (r) => ({ ...r, status: "sending", acted_by: userId, acted_at: Date.now() }));
  if (!lock.ok) {
    const cur = lock.current;
    const who = cur?.acted_by ? ` by <@${cur.acted_by}>` : "";
    if (responseUrl) await ephemeral(responseUrl, cur?.status === "sending"
      ? `Already being sent${who}. Nothing sent twice.`
      : `Already ${cur?.status || "closed"}${who}. Nothing sent.`);
    return;
  }
  const fresh = lock.current;

  const check = await checkThread(env, fresh);
  if (check.answered) {
    const a = check.answered;
    fresh.status = "answered_elsewhere";
    fresh.answered_elsewhere = a;
    await saveDraft(env, fresh);
    const line = `Not sent: ${esc(a.from || "someone on the team")} ${a.scheduled ? "already has a reply scheduled for" : "already replied in this thread"} ${a.at ? slackTime(a.at) : ""}` +
      `${a.preview ? `: "${esc(a.preview)}"` : ""}. Clicked by <@${userId}>.`;
    await updateCard(env, fresh, line).catch(() => {});
    await tellUser(env, fresh, responseUrl, userId, "Not sent: this lead was already answered in the thread (see the card). Nothing went out.");
    await startSequence(env, fuDeps(), fresh, a.at, "manual");
    return;
  }
  if (check.error) console.warn(`Thread check skipped for ${fresh.email_id}: ${check.error}`);

  const res = await fetch(`${INSTANTLY_BASE}/emails/reply`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.INSTANTLY_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      reply_to_uuid: fresh.email_id,
      eaccount: fresh.eaccount,
      subject: fresh.subject,
      body: { text: textWithLinks(text, fresh.podcasts), html: textToHtml(text, fresh.podcasts) },
    }),
  });

  if (!res.ok) {
    const err = (await res.text()).slice(0, 300);
    fresh.status = "pending";
    fresh.acted_by = null;
    await saveDraft(env, fresh);
    await slackPost(env, fresh.channel, {
      thread_ts: fresh.thread_ts || fresh.ts,
      text: `Send FAILED (Instantly ${res.status}): ${err}. The draft is still pending, try again or reply from Unibox.`,
    });
    return;
  }

  if (check.leadRepliedAgain) {
    await tellUser(env, fresh, responseUrl, userId,
      `Sent. Heads up: ${fresh.lead_name} wrote again after this message, so check their newest card in this thread.`);
  }
  fresh.status = "sent";
  fresh.edited = Boolean(edited && text.trim() !== (fresh.draft || "").trim());
  fresh.sent_text = text;
  fresh.sent_at = Date.now();
  await saveDraft(env, fresh);
  await markSent(env, "email", fresh.lead_email);
  await updateCard(env, fresh, `Sent${edited ? " (edited)" : ""} by <@${userId}> ${slackTime(fresh.sent_at)}`);
  if (edited && text.trim() !== (fresh.draft || "").trim()) await logEdit(env, fresh, text, userId, null);

  await startSequence(env, fuDeps(), fresh, fresh.sent_at, "sent");
}

async function checkThread(env, rec) {
  try {
    const headers = { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` };
    const r1 = await fetch(`${INSTANTLY_BASE}/emails/${rec.email_id}`, { headers });
    if (!r1.ok) return { error: `get email ${r1.status}` };
    const reply = await r1.json();
    const after = Date.parse(reply.timestamp_email || reply.timestamp_created || "") || rec.created_at || 0;
    const qs = reply.thread_id
      ? new URLSearchParams({ search: `thread:${reply.thread_id}`, limit: "50", sort_order: "desc" })
      : new URLSearchParams({ lead: rec.lead_email, limit: "50", sort_order: "desc" });
    const r2 = await fetch(`${INSTANTLY_BASE}/emails?${qs}`, { headers });
    if (!r2.ok) return { error: `list emails ${r2.status}` };
    const items = (await r2.json()).items || [];
    const sameThread = items.filter((e) => e.id !== reply.id && (!reply.thread_id || e.thread_id === reply.thread_id));
    const when = (e) => Date.parse(e.timestamp_email || e.timestamp_created || "") || 0;
    const ours = sameThread.filter((e) => (e.ue_type === 3 || e.ue_type === 4) && when(e) > after);
    const fromLead = sameThread.filter((e) => e.ue_type === 2 && when(e) > after && !e.is_auto_reply);
    const first = ours.sort((a, b) => when(a) - when(b))[0];
    return {
      answered: first ? {
        from: first.from_address_email || first.eaccount || "",
        at: when(first),
        preview: String(first.content_preview || first.body?.text || "").replace(/\s+/g, " ").slice(0, 120),
        scheduled: first.ue_type === 4,
      } : null,
      leadRepliedAgain: fromLead.length > 0,
    };
  } catch (err) {
    return { error: err.message };
  }
}

async function tellUser(env, rec, responseUrl, userId, text) {
  if (responseUrl) return ephemeral(responseUrl, text).catch(() => {});
  if (rec.channel) {
    return slackPost(env, rec.channel, { thread_ts: rec.thread_ts || rec.ts, text: `<@${userId}> ${text}` }).catch(() => {});
  }
}

async function closeCard(env, rec, status, userId, line) {
  const lock = await swapDraft(env, rec.email_id, "pending", (r) => ({ ...r, status, acted_by: userId, acted_at: Date.now() }));
  if (!lock.ok) return;
  await updateCard(env, lock.current, line);
}

async function guardPending(rec, responseUrl) {
  if (rec.status === "pending") return true;
  const who = rec.acted_by ? ` by <@${rec.acted_by}>` : "";
  await ephemeral(responseUrl, `Already ${rec.status}${who}.`);
  return false;
}

async function logEdit(env, rec, finalText, userId, reason) {

  await recordFeedback(env, { kind: finalText ? "edit" : "reject", channel: "email", rec, finalText, reason, userId });
  if (!env.SLACK_EDITS_CHANNEL) return;
  const blocks = [
    section(`*${finalText ? "Edited before send" : "Rejected"}* by <@${userId}> · ${esc(rec.lead_name)} · ${esc(rec.campaign_name)} · intent ${esc(rec.intent)}`),
    section(`*Prospect wrote:*\n${quote(rec.latest)}`),
    section(`*AI draft:*\n${quote(rec.draft || "(none)")}`),
  ];
  if (finalText) blocks.push(section(`*Sent instead:*\n${quote(finalText)}`));
  if (reason) blocks.push(section(`*Reason:* ${esc(reason)}`));
  await slackPost(env, env.SLACK_EDITS_CHANNEL, { text: "Draft edit log", blocks });
}

function cardBlocks(rec, doneLine) {
  const header = `*${esc(rec.lead_name)}* <mailto:${rec.lead_email}|${esc(rec.lead_email)}>\n` +
    `${esc(rec.campaign_name)}${rec.brand ? ` · writing as *${esc(rec.brand)}*` : ""} · from ${esc(rec.eaccount)} · intent *${esc(rec.intent)}* (${esc(rec.confidence)})`;
  const blocks = [section(header), section(`*Their reply:*\n${quote(rec.latest)}`)];

  if (rec.sent_text) {
    blocks.push(section(`*Sent reply:*\n${slackLinkShows(quote(rec.sent_text), rec.podcasts)}`));
  } else if (rec.action === "DRAFT") {
    blocks.push(section(`*Draft reply:*\n${slackLinkShows(quote(rec.draft), rec.podcasts)}`));
  } else if (rec.action === "ESCALATE") {
    blocks.push(section(`*Needs a human:* ${esc(rec.escalation_reason || "see note")}`));
  } else {
    blocks.push(section(`*No reply needed* (${esc(rec.intent)})`));
  }

  if (rec.research && !rec.sent_text && (rec.research.firm_summary || rec.research.pain_points?.length || rec.research.ai_visibility?.query)) {
    const r = rec.research;
    const v = r.ai_visibility || {};
    const found = v.found === "yes" ? "Shows up" : v.found === "no" ? "Does NOT show up" : "Unclear";
    const lines = [];
    if (r.firm_summary) lines.push(`${esc(r.firm_summary)}${r.website ? ` (<${r.website}|site>)` : ""}`);
    if (r.profile_note) lines.push(`Person: ${esc(r.profile_note)}${r.linkedin_url ? ` (<${r.linkedin_url}|LinkedIn>)` : ""}`);
    if (r.personal_hook) lines.push(`Hook: ${esc(r.personal_hook)}`);
    for (const p of r.pain_points || []) lines.push(`Pain point (${esc(p.source)}): *${esc(p.pain)}*. Seen: ${esc(p.evidence)}`);
    if (v.query && !r.search_error) {
      lines.push(`AI visibility for "${esc(v.query)}": *${found}*${v.position_note ? `. ${esc(v.position_note)}` : ""}`);
      if (v.competitors?.length) lines.push(`Showing instead: ${esc(v.competitors.join(", "))}`);
    }
    blocks.push(section(`*Lead research* (team only${r.confidence ? `, ${esc(r.confidence)} confidence` : ""}${r.cached ? ", cached" : ""}):\n${lines.join("\n")}`));
  }

  if (rec.podcasts?.length) {
    const lines = rec.podcasts.map((p) =>
      `• ${p.url ? `<${p.url}|${esc(p.name)}>` : `*${esc(p.name)}* (no listen link found)`}` +
      `${p.genre ? ` (${esc(p.genre)})` : ""}${p.why ? `: ${esc(p.why)}` : ""}` +
      `${p.apple && p.spotify ? ` · <${p.spotify}|Spotify>` : ""}`);
    blocks.push(section(`*Podcast picks (PodPitch):*\n${lines.join("\n")}`));
  }

  const ctxLines = [];
  if (rec.research?.error) ctxLines.push(`Research failed: ${esc(rec.research.error.slice(0, 200))}`);
  else if (rec.research?.site_error && !rec.research?.firm_summary) ctxLines.push(`Research: website not readable (${esc(rec.research.site_error)})`);
  if (rec.research?.search_error) ctxLines.push(`AI visibility check skipped: ${esc(rec.research.search_error.slice(0, 160))}`);
  if (rec.podcast_thread) {
    if (rec.podcast_error && !rec.podcasts?.length) ctxLines.push(`PodPitch: ${esc(rec.podcast_error)}. Add shows by hand if needed.`);
    else if (!rec.podcasts?.length) ctxLines.push("PodPitch: no shows used in this draft.");
    if (rec.podcast_requested) ctxLines.push(`They asked for: ${esc(rec.podcast_requested)}`);
    if (rec.podcast_queries?.length) ctxLines.push(`PodPitch searched: ${esc(rec.podcast_queries.join(" | "))}`);
  }
  if (rec.note) ctxLines.push(`Note: ${esc(rec.note)}`);
  if (rec.follow_up_date) ctxLines.push(`Follow up on ${esc(rec.follow_up_date)}`);
  if (rec.warnings?.length) ctxLines.push(`WARNING: ${esc(rec.warnings.join(", "))}`);
  if (ctxLines.length) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: ctxLines.join("\n") }] });

  if (doneLine) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: doneLine }] });
    if (rec.unibox_url) blocks.push(actionsBlock([urlButton("Open in Unibox", rec.unibox_url)]));
    return blocks;
  }

  const id = rec.email_id;
  if (rec.action === "DRAFT") {
    blocks.push(actionsBlock([
      { type: "button", style: "primary", action_id: "approve", value: id, text: pt("Approve & send"),
        confirm: { title: pt("Send this reply?"), text: pt(`It goes to ${rec.lead_email} from ${rec.eaccount}.`), confirm: pt("Send"), deny: pt("Cancel") } },
      { type: "button", action_id: "edit", value: id, text: pt("Edit") },
      { type: "button", style: "danger", action_id: "reject", value: id, text: pt("Reject") },
      urlButton("Open in Unibox", rec.unibox_url),
    ]));
  } else if (rec.action === "ESCALATE") {
    blocks.push(actionsBlock([
      { type: "button", style: "primary", action_id: "write", value: id, text: pt("Write reply") },
      { type: "button", action_id: "handled", value: id, text: pt("Mark handled") },
      urlButton("Open in Unibox", rec.unibox_url),
    ]));
  } else if (rec.unibox_url) {
    blocks.push(actionsBlock([urlButton("Open in Unibox", rec.unibox_url)]));
  }
  return blocks;
}

function editModal(rec, blank) {
  return {
    type: "modal",
    callback_id: "edit_modal",
    private_metadata: rec.email_id,
    title: pt(blank ? "Write reply" : "Edit reply"),
    submit: pt("Send"),
    close: pt("Cancel"),
    blocks: [
      section(`To *${esc(rec.lead_email)}* from *${esc(rec.eaccount)}*\n*They wrote:*\n${quote(rec.latest).slice(0, 2500)}`),
      {
        type: "input", block_id: "body", label: pt("Reply"),
        element: { type: "plain_text_input", action_id: "text", multiline: true, initial_value: blank ? "" : rec.draft.slice(0, 2900) },
      },
    ],
  };
}

function rejectModal(rec) {
  return {
    type: "modal",
    callback_id: "reject_modal",
    private_metadata: rec.email_id,
    title: pt("Reject draft"),
    submit: pt("Reject"),
    close: pt("Cancel"),
    blocks: [{
      type: "input", block_id: "reason", optional: true, label: pt("Why? (helps tune the AI)"),
      element: { type: "plain_text_input", action_id: "text", multiline: true },
    }],
  };
}

async function updateCard(env, rec, doneLine) {
  if (!rec.channel || !rec.ts) return;
  await slackApi(env, "chat.update", { channel: rec.channel, ts: rec.ts, text: doneLine, blocks: cardBlocks(rec, doneLine) });
}

const pt = (text) => ({ type: "plain_text", text: String(text).slice(0, 75), emoji: false });
const section = (text) => ({ type: "section", text: { type: "mrkdwn", text: String(text).slice(0, 2990) } });
const actionsBlock = (elements) => ({ type: "actions", elements: elements.filter(Boolean) });
const urlButton = (label, url) => (url ? { type: "button", action_id: "open_unibox", text: pt(label), url } : null);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const quote = (s) => esc(String(s || "").slice(0, 2500)).split("\n").map((l) => `>${l}`).join("\n");
const slackTime = (ms) => `<!date^${Math.floor(ms / 1000)}^{date_short_pretty} {time}|${new Date(ms).toISOString()}>`;

function calDeps() {
  return { ...fuDeps(), stopSequenceFor, sequenceInfo, closeReplyCardsFor };
}

async function closeReplyCardsFor(env, leadEmail, line) {
  const email = String(leadEmail || "").toLowerCase();
  const list = await env.HANDOFF_KV.list({ prefix: "pend:" });
  let n = 0;
  for (const k of list.keys) {
    const id = k.name.slice(5);
    const rec = await loadDraft(env, id).catch(() => null);
    if (!rec || rec.status !== "pending" || String(rec.lead_email || "").toLowerCase() !== email) continue;
    const lock = await swapDraft(env, id, "pending", (r) => ({ ...r, status: "booked", acted_at: Date.now() }));
    if (!lock.ok) continue;
    await updateCard(env, lock.current, line).catch(() => {});
    n++;
  }
  return n;
}

function fuDeps() {
  return {
    ...liDeps(), buildSystemPrompt, brandByKey, senderFirstName, lintDraft, textToHtml, textWithLinks, permalink,
  };
}

function coachDeps() {
  return { ...liDeps(), isApprover };
}

async function handleSlackCommand(request, env, ctx) {
  const raw = await request.text();
  if (!(await verifySlack(request, raw, env.SLACK_SIGNING_SECRET))) return new Response("bad signature", { status: 401 });
  const form = new URLSearchParams(raw);
  const command = form.get("command") || "";
  if (command === "/coach") return handleCoachCommand(env, ctx, coachDeps(), form, form.get("user_id") || "");
  if (command === "/draft") return handleDraftCommand(env, ctx, coachDeps(), form, form.get("user_id") || "");
  return Response.json({ response_type: "ephemeral", text: `Unknown command ${command}` });
}

function liDeps() {
  return {
    slackPost, slackApi, ephemeral, section, esc, quote, slackTime,
    saveDraft, loadDraft, deleteDraft, claimDraft, swapDraft, waitForDraft, draftMissingText,
    researchLead, researchText, brandFor, calendlyFor, cleanCalendlyLinks, buildLinkedinPrompt,
    recordFeedback, learnedRulesText,
  };
}

async function slackApi(env, method, body) {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Slack ${method}: ${data.error}`);
  return data;
}

const slackPost = (env, channel, msg) => {
  if (!channel) throw new Error("Slack channel ID var is not set");
  return slackApi(env, "chat.postMessage", { channel, unfurl_links: false, ...msg });
};

async function ephemeral(responseUrl, text) {
  if (!responseUrl) return;
  await fetch(responseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
  });
}

async function verifySlack(request, raw, secret) {
  const ts = request.headers.get("X-Slack-Request-Timestamp");
  const sig = request.headers.get("X-Slack-Signature");
  if (!ts || !sig || !secret) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > SLACK_MAX_AGE_SECONDS) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`));
  const expected = "v0=" + [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(expected, sig);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function isApprover(env, userId) {
  const list = String(env.SLACK_APPROVERS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 && list.includes(userId);
}

const draftStub = (env, emailId) => env.DRAFTS ? env.DRAFTS.get(env.DRAFTS.idFromName(String(emailId))) : null;

async function kvDraft(env, emailId) {
  const v = await env.HANDOFF_KV.get(`draft:${emailId}`);
  return v ? JSON.parse(v) : null;
}

async function loadDraft(env, emailId) {
  if (!emailId) return null;
  const stub = draftStub(env, emailId);
  if (stub) {
    const rec = await stub.read();
    if (rec) return rec;
  }
  return kvDraft(env, emailId);
}

async function saveDraft(env, rec) {
  const stub = draftStub(env, rec.email_id);
  if (stub) await stub.write(rec);
  else await env.HANDOFF_KV.put(`draft:${rec.email_id}`, JSON.stringify(rec), { expirationTtl: DRAFT_TTL_SECONDS });
  await indexPending(env, rec);
  await logDraft(env, rec);
}

async function indexPending(env, rec) {
  if (!rec?.email_id || rec.status === "processing" || rec.kind === "linkedin" || rec.kind === "followup") return;
  const key = `pend:${rec.email_id}`;
  try {
    if (rec.status === "pending" && rec.channel && rec.ts) {
      await env.HANDOFF_KV.put(key, String(rec.created_at || Date.now()), { expirationTtl: Math.ceil(DRAFT_EXPIRY_MS / 1000) + 3600 });
    } else {
      await env.HANDOFF_KV.delete(key);
    }
  } catch (err) {
    console.warn(`Pending list update failed for ${rec.email_id}: ${err.message}`);
  }
}

async function deleteDraft(env, emailId) {
  const stub = draftStub(env, emailId);
  if (stub) await stub.remove().catch(() => {});
  await env.HANDOFF_KV.delete(`draft:${emailId}`).catch(() => {});
}

async function claimDraft(env, emailId) {
  if (await kvDraft(env, emailId)) return false;
  const stub = draftStub(env, emailId);
  const rec = { email_id: emailId, status: "processing", created_at: Date.now() };
  if (stub) return stub.claim(rec);
  await env.HANDOFF_KV.put(`draft:${emailId}`, JSON.stringify(rec), { expirationTtl: DRAFT_TTL_SECONDS });
  return true;
}

async function swapDraft(env, emailId, from, change) {
  const stub = draftStub(env, emailId);
  if (stub) {
    let cur = await stub.read();
    if (!cur) {
      cur = await kvDraft(env, emailId);
      if (!cur) return { ok: false, current: null };
      await stub.claim(cur);
    }
    if (cur.status !== from) return { ok: false, current: cur };
    const out = await stub.swap(from, change(cur));
    if (out.ok) { await indexPending(env, out.current); await logDraft(env, out.current); }
    return out;
  }
  const cur = await kvDraft(env, emailId);
  if (!cur || cur.status !== from) return { ok: false, current: cur };
  const next = change(cur);
  await saveDraft(env, next);
  return { ok: true, current: next };
}

const SWEEP_MAX = 40;
const SWEEP_MIN_AGE_MS = 3 * 60e3;

async function sweepAnswered(env, opts = {}) {
  if (opts.backfill) await backfillPending(env);
  const list = await env.HANDOFF_KV.list({ prefix: "pend:", limit: 1000 });
  const keys = list.keys.map((k) => k.name.slice(5));
  const out = { pending: keys.length, checked: 0, closed: [], errors: [] };
  for (const emailId of keys.slice(0, SWEEP_MAX)) {
    const rec = await loadDraft(env, emailId).catch(() => null);
    if (!rec || rec.status !== "pending") {
      await env.HANDOFF_KV.delete(`pend:${emailId}`).catch(() => {});
      continue;
    }
    if (Date.now() - (rec.created_at || 0) < SWEEP_MIN_AGE_MS) continue;
    out.checked++;
    const check = await checkThread(env, rec);
    if (check.error) { out.errors.push(`${rec.lead_email}: ${check.error}`); continue; }
    if (!check.answered) continue;
    const a = check.answered;
    const lock = await swapDraft(env, emailId, "pending", (r) => ({ ...r, status: "answered_elsewhere", answered_elsewhere: a, acted_at: Date.now() }));
    if (!lock.ok) continue;
    const line = `Closed: ${esc(a.from || "someone on the team")} ${a.scheduled ? "has a reply scheduled for" : "already replied outside Slack"} ${a.at ? slackTime(a.at) : ""}` +
      `${a.preview ? `: "${esc(a.preview)}"` : ""}. Nothing was sent from this card.`;
    if (!opts.dry) {
      await updateCard(env, lock.current, line).catch((e) => out.errors.push(`${rec.lead_email}: card ${e.message}`));
      await startSequence(env, fuDeps(), lock.current, a.at, "manual");
    }
    out.closed.push(rec.lead_email);
  }
  return out;
}

async function backfillPending(env) {
  let cursor;
  do {
    const page = await env.HANDOFF_KV.list({ prefix: "draft:", cursor, limit: 1000 });
    for (const k of page.keys) {
      const emailId = k.name.slice(6);
      const rec = await loadDraft(env, emailId).catch(() => null);
      if (rec?.status === "pending" && Date.now() - (rec.created_at || 0) < DRAFT_EXPIRY_MS) await indexPending(env, rec);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
}

async function handleReportRun(env, url) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  try {
    return Response.json(await runWeeklyReport(env, { slackPost, esc }, {
      dry: url.searchParams.get("dry") === "1",
      days: Number(url.searchParams.get("days") || 7),
    }));
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

async function handleSweepRun(env, url) {
  if (url.searchParams.get("key") !== env.RUN_SECRET) return new Response("unauthorized", { status: 401 });
  try {
    return Response.json(await sweepAnswered(env, { backfill: url.searchParams.get("backfill") === "1" }));
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }
}

async function waitForDraft(env, emailId, ms) {
  const end = Date.now() + ms;
  let rec = await loadDraft(env, emailId);
  while ((!rec || rec.status === "processing") && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 700));
    rec = await loadDraft(env, emailId);
  }
  return rec;
}

function draftMissingText(rec) {
  if (rec?.status === "processing") return "This draft is still being prepared. Try again in a few seconds.";
  return "This draft was not found (older than 7 days, or from before the move to the new worker). Reply from Unibox, or press Retry draft if there is a failed card for it.";
}

function textToHtml(text, podcasts = []) {
  const shows = (podcasts || []).filter((p) => p?.url && p?.name);
  return String(text).replace(/\r/g, "").split("\n").map((l) => {
    if (!l.trim()) return "<div><br /></div>";
    let h = esc(l);
    const marks = [];

    h = h.replace(/\[([^\]\n]{1,80})\]\((https?:\/\/[^\s)]+)\)/g, (_, label, u) => {
      marks.push(`<a href="${u}">${label}</a>`);
      return `\u0000${marks.length - 1}\u0000`;
    });

    h = h.replace(/https?:\/\/(?:www\.)?calendly\.com\/[^\s<>"'\u0000]+/g, (u) => {
      marks.push(`<a href="${u}">book a time here</a>`);
      return `\u0000${marks.length - 1}\u0000`;
    });
    shows.forEach((p) => {
      const f = findShow(h, { ...p, aliases: (p.aliases || [p.name]).map(esc) });
      if (f) {
        marks.push(`<a href="${esc(p.url)}">${f.text}</a>`);
        h = h.slice(0, f.index) + `\u0000${marks.length - 1}\u0000` + h.slice(f.index + f.text.length);
      }
    });
    h = h.replace(/https?:\/\/[^\s<>"'\u0000]+/g, (u) => `<a href="${u}">${u}</a>`);
    h = h.replace(/\u0000(\d+)\u0000/g, (_, n) => marks[Number(n)]);
    return `<div>${h}</div>`;
  }).join("");
}

function textWithLinks(text, podcasts = []) {
  let t = String(text).replace(/\[([^\]\n]{1,80})\]\((https?:\/\/[^\s)]+)\)/g, "$1 ($2)");
  for (const p of (podcasts || [])) {
    if (!p?.url || !p?.name) continue;
    const f = findShow(t, p);
    if (f) t = t.slice(0, f.index + f.text.length) + ` (${p.url})` + t.slice(f.index + f.text.length);
  }
  return t;
}

function slackLinkShows(quoted, podcasts = []) {

  let q = quoted.replace(/\[([^\]\n]{1,80})\]\((https?:\/\/[^\s)]+)\)/g, "<$2|$1>");
  for (const p of (podcasts || [])) {
    if (!p?.url || !p?.name) continue;
    const f = findShow(q, { ...p, aliases: (p.aliases || [p.name]).map(esc) });
    if (f) q = q.slice(0, f.index) + `<${p.url}|${f.text}>` + q.slice(f.index + f.text.length);
  }
  return q;
}

async function notify(env, text) {
  if (!env.SLACK_WEBHOOK_URL) return;
  await fetch(env.SLACK_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));