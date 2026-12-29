import { buildPlaybook, writeDraft } from "./drafter.js";
import { listKnowledge } from "./coach.js";
import { activeRules } from "./learning.js";

const SERVER = { name: "tpx-sales-brain", version: "1.0.0" };
const DEFAULT_PROTOCOL = "2025-06-18";

const TOOLS = [
  {
    name: "get_playbook",
    title: "TPX playbook",
    description: "Latest TPX and ASIE sales writing playbook: copy rules (no colons, dashes, emojis, quotes), brands, booking links, reply guidance, team rules and every approved sales tip from Daniel G videos. Call this before writing any sales email, reply, follow up or LinkedIn message for Trustpoint Xposure or AI Search Engineers.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "draft_reply",
    title: "Draft a reply",
    description: "Writes a reply to a lead or client email using the live TPX outbound rules and approved tips. Returns the draft text only. Nothing is sent.",
    inputSchema: {
      type: "object",
      properties: {
        email: { type: "string", description: "The email to reply to, with the earlier thread if available" },
        brand: { type: "string", enum: ["tpx", "asie"], description: "Write as Trustpoint Xposure (tpx) or AI Search Engineers (asie). Default tpx" },
        sender: { type: "string", description: "First name to sign off with, for example ava" },
        note: { type: "string", description: "Anything specific, for example answer the price question or push for a call" },
      },
      required: ["email"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "search_sales_tips",
    title: "Search sales videos",
    description: "Searches the saved sales and cold email videos (Daniel G and others) and returns matching summaries, tips and links. Use it to answer questions like what does Daniel G say about follow ups.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Words to search for" }, limit: { type: "integer", minimum: 1, maximum: 20 } },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "recent_videos",
    title: "Recent sales videos",
    description: "Lists the most recent sales videos the system learned from, with summary, tips and link.",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 20 } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_rules",
    title: "Active rules",
    description: "Lists the active team rules and approved sales tips that every TPX draft follows.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

const videoText = (v) => `${v.creator} · ${v.title}\n${v.url}\n${v.summary}\n${(v.tips || []).map((t) => `- ${t.rule}`).join("\n")}`;

async function callTool(env, name, args = {}) {
  if (name === "get_playbook") return buildPlaybook(env);
  if (name === "draft_reply") {
    const email = String(args.email || "").trim();
    if (email.length < 5) throw new Error("email is required");
    const out = await writeDraft(env, {
      email,
      brand: args.brand === "asie" ? "asie" : "tpx",
      sender: String(args.sender || "").trim().split(/\s+/)[0].toLowerCase(),
      note: String(args.note || ""),
    });
    if (out.noReply) return `No reply needed. ${out.note}`;
    return `${out.draft}${out.note ? `\n\nCheck: ${out.note}` : ""}${out.warnings?.length ? `\nWarnings: ${out.warnings.join(", ")}` : ""}`;
  }
  if (name === "search_sales_tips") {
    const rows = await listKnowledge(env, { q: String(args.query || ""), limit: Math.min(Number(args.limit) || 8, 20) });
    return rows.length ? rows.map(videoText).join("\n\n") : "No saved video matches that. Try other words, or recent_videos.";
  }
  if (name === "recent_videos") {
    const rows = await listKnowledge(env, { limit: Math.min(Number(args.limit) || 10, 20) });
    return rows.length ? rows.map(videoText).join("\n\n") : "No videos saved yet.";
  }
  if (name === "list_rules") {
    const rules = await activeRules(env);
    if (!rules.length) return "No approved rules yet.";
    return rules.map((r) => `- ${r.text}${r.scope?.src ? ` [tip from ${r.scope.src.creator}]` : " [team rule]"}`).join("\n");
  }
  throw new Error(`Unknown tool ${name}`);
}

const result = (id, res) => ({ jsonrpc: "2.0", id, result: res });
const error = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handleMessage(env, msg) {
  const { id, method, params = {} } = msg || {};
  if (id === undefined || id === null) return null;
  if (method === "initialize") {
    return result(id, {
      protocolVersion: params.protocolVersion || DEFAULT_PROTOCOL,
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER,
      instructions: "TPX Sales Brain. Before writing any sales email, reply, follow up or LinkedIn message for Trustpoint Xposure (TPX) or AI Search Engineers (ASIE), call get_playbook and follow it. The copy rules always win. Nothing here sends messages.",
    });
  }
  if (method === "ping") return result(id, {});
  if (method === "tools/list") return result(id, { tools: TOOLS });
  if (method === "tools/call") {
    try {
      const text = await callTool(env, params.name, params.arguments || {});
      return result(id, { content: [{ type: "text", text: String(text).slice(0, 100000) }], isError: false });
    } catch (err) {
      return result(id, { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true });
    }
  }
  if (method === "resources/list") return result(id, { resources: [] });
  if (method === "prompts/list") return result(id, { prompts: [] });
  return error(id, -32601, `Method not found: ${method}`);
}

export async function handleMcp(request, env, secret) {
  if (!env.MCP_SECRET || secret !== env.MCP_SECRET) return new Response("unauthorized", { status: 401 });
  if (request.method === "GET") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  let body;
  try { body = await request.json(); } catch { return Response.json(error(null, -32700, "Parse error"), { status: 400 }); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleMessage(env, m)))).filter(Boolean);
    return out.length ? Response.json(out) : new Response(null, { status: 202 });
  }
  const out = await handleMessage(env, body);
  return out ? Response.json(out) : new Response(null, { status: 202 });
}