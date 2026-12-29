import { bookingStats } from './calendly.js';

const INSTANTLY = 'https://api.instantly.ai/api/v2';
const AIMFOX = 'https://api.aimfox.com/api/v2';
const CLAUDE_URL = 'https://api.anthropic.com/v1/messages';
const LETTERS = 'ABCDEFGHIJ';
const MIN_SENT_FOR_RATE = 20;

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const n = (v) => Number(v) || 0;
const fmt = (v) => n(v).toLocaleString('en-US');
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '0%');
const dot = (level) => (level === 'red' ? '🔴' : level === 'amber' ? '🟡' : '🟢');
const stripHtml = (h) =>
	String(h || '')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/\{\{[^}]+\}\}/g, '…')
		.replace(/\s+/g, ' ')
		.trim();

function period(now = Date.now()) {
	const today = new Date(day(now) + 'T00:00:00Z').getTime();
	const dow = new Date(today).getUTCDay();
	const days = dow === 1 ? 3 : 1;
	const from = today - days * 86400e3;
	return { from, to: today, start: day(from), end: day(today - 86400e3), label: days === 3 ? 'Fri to Sun' : 'yesterday', days };
}

async function instantly(env, path) {
	const res = await fetch(`${INSTANTLY}${path}`, { headers: { Authorization: `Bearer ${env.INSTANTLY_API_KEY}` } });
	if (!res.ok) throw new Error(`Instantly ${path.split('?')[0]} ${res.status}`);
	return res.json();
}

async function pages(env, path) {
	const all = [];
	let after = '';
	for (let i = 0; i < 10; i++) {
		const j = await instantly(
			env,
			`${path}${path.includes('?') ? '&' : '?'}limit=100${after ? `&starting_after=${encodeURIComponent(after)}` : ''}`,
		);
		const items = j.items || [];
		all.push(...items);
		if (items.length < 100 || !j.next_starting_after) break;
		after = j.next_starting_after;
	}
	return all;
}

const asList = (j) => (Array.isArray(j) ? j : j?.result || j?.items || j?.data || []);

async function aimfox(env, path) {
	const res = await fetch(`${AIMFOX}${path}`, { headers: { Authorization: `Bearer ${env.AIMFOX_API_KEY}` } });
	if (!res.ok) throw new Error(`Aimfox ${path} ${res.status}`);
	return res.json();
}

function variantLabel(campaign, step, variant) {
	const st = campaign?.sequences?.[0]?.steps?.[Number(step)];
	const v = st?.variants?.[Number(variant)];
	const subject = stripHtml(v?.subject || '');
	const body = stripHtml(v?.body || '');
	const hint = subject || body.split(' ').slice(0, 7).join(' ');
	return `${LETTERS[Number(variant)] || variant}${hint ? ` (${hint.slice(0, 45)})` : ''}`;
}

async function collectEmail(env, p) {
	const out = { accounts: [], campaigns: [], errors: [] };
	const [accounts, campaigns] = await Promise.all([pages(env, '/accounts'), pages(env, '/campaigns')]);
	const running = campaigns.filter((c) => c.status === 1);
	const inRunning = new Set(running.flatMap((c) => (c.email_list || []).map((e) => String(e).toLowerCase())));
	const active = accounts;

	const sentBy = new Map();
	for (let i = 0; i < active.length; i += 100) {
		const emails = active
			.slice(i, i + 100)
			.map((a) => a.email)
			.join(',');
		try {
			const rows = asList(
				await instantly(env, `/accounts/analytics/daily?${new URLSearchParams({ emails, start_date: p.start, end_date: p.end })}`),
			);
			for (const r of rows) {
				const k = String(r.email_account || '').toLowerCase();
				const cur = sentBy.get(k) || { sent: 0, bounced: 0 };
				cur.sent += n(r.sent);
				cur.bounced += n(r.bounced);
				sentBy.set(k, cur);
			}
		} catch (err) {
			out.errors.push(err.message);
		}
	}
	out.accounts = active.map((a) => {
		const s = sentBy.get(String(a.email).toLowerCase()) || { sent: 0, bounced: 0 };
		const score = a.stat_warmup_score;
		const problem =
			a.status !== 1
				? a.status === 2
					? 'paused'
					: 'connection or sending error'
				: score !== undefined && score < 90
					? `warmup health ${score}%`
					: '';
		return {
			email: a.email,
			status: a.status,
			score,
			limit: n(a.daily_limit),
			sent: s.sent,
			bounced: s.bounced,
			problem,
			inUse: inRunning.has(String(a.email).toLowerCase()),
		};
	});

	for (const c of running) {
		try {
			const [periodStats, allTime, steps, full] = await Promise.all([
				instantly(env, `/campaigns/analytics?${new URLSearchParams({ id: c.id, start_date: p.start, end_date: p.end })}`).then(
					(j) => asList(j)[0] || {},
				),
				instantly(env, `/campaigns/analytics?${new URLSearchParams({ id: c.id })}`).then((j) => asList(j)[0] || {}),
				instantly(
					env,
					`/campaigns/analytics/steps?${new URLSearchParams({ campaign_id: c.id, start_date: day(p.to - 7 * 86400e3), end_date: p.end })}`,
				)
					.then(asList)
					.catch(() => []),
				instantly(env, `/campaigns/${c.id}`).catch(() => c),
			]);
			const leadsLeft = Math.max(0, n(allTime.leads_count) - n(allTime.contacted_count));
			const newPerDay = n(periodStats.new_leads_contacted_count) / p.days;
			const byStep = new Map();
			for (const s of steps) {
				if (s.step === null || s.step === undefined) continue;
				const list = byStep.get(String(s.step)) || [];
				list.push({ variant: s.variant, sent: n(s.sent), replies: n(s.unique_replies), label: variantLabel(full, s.step, s.variant) });
				byStep.set(String(s.step), list);
			}
			out.campaigns.push({
				id: c.id,
				name: c.name,
				sent: n(periodStats.emails_sent_count),
				newLeads: n(periodStats.new_leads_contacted_count),
				replies: n(periodStats.reply_count_unique),
				autoReplies: n(periodStats.reply_count_automatic_unique),
				bounced: n(periodStats.bounced_count),
				unsub: n(periodStats.unsubscribed_count),
				opportunities: n(periodStats.total_opportunities),
				leadsTotal: n(allTime.leads_count),
				leadsLeft,
				daysLeft: newPerDay > 0 ? Math.round(leadsLeft / newPerDay) : null,
				dailyLimit: n(c.daily_limit),
				steps: [...byStep.entries()]
					.sort((a, b) => Number(a[0]) - Number(b[0]))
					.map(([step, vs]) => ({ step: Number(step) + 1, variants: vs.sort((a, b) => Number(a.variant) - Number(b.variant)) })),
			});
		} catch (err) {
			out.errors.push(`${c.name}: ${err.message}`);
		}
	}
	return out;
}

async function collectLinkedin(env) {
	const out = { accounts: [], campaigns: [], error: '' };
	if (!env.AIMFOX_API_KEY) {
		out.error = 'AIMFOX_API_KEY not set';
		return out;
	}
	try {
		const [acc, camps] = await Promise.all([aimfox(env, '/accounts'), aimfox(env, '/campaigns')]);
		out.accounts = (acc.accounts || asList(acc)).map((a) => ({
			name: String(a.full_name || `${a.first_name || ''} ${a.last_name || ''}`)
				.replace(/\s+/g, ' ')
				.trim(),
			state: a.state || '',
			disabled: Boolean(a.disabled),
		}));
		const active = (camps.campaigns || asList(camps)).filter((c) => /active/i.test(String(c.state || c.status || '')));
		for (const c of active) {
			try {
				const m = (await aimfox(env, `/campaigns/${c.id}/metrics`)).metrics || {};
				const key = `daily:af:${c.id}`;
				const prev = JSON.parse((await env.HANDOFF_KV.get(key)) || 'null');
				await env.HANDOFF_KV.put(key, JSON.stringify({ at: Date.now(), m }), { expirationTtl: 30 * 86400 });
				const d = (f) => (prev ? Math.max(0, n(m[f]) - n(prev.m?.[f])) : null);
				out.campaigns.push({
					name: c.name,
					targets: n(c.target_count),
					total: {
						sent: n(m.sent_connections),
						accepted: n(m.accepted_connections),
						messages: n(m.sent_messages),
						replies: n(m.replies) + n(m.inmail_replies),
					},
					delta: prev
						? {
								sent: d('sent_connections'),
								accepted: d('accepted_connections'),
								messages: d('sent_messages'),
								replies: (d('replies') || 0) + (d('inmail_replies') || 0),
							}
						: null,
				});
			} catch (err) {
				out.campaigns.push({ name: c.name, error: err.message });
			}
		}
	} catch (err) {
		out.error = err.message;
	}
	return out;
}

async function improvements(env, data) {
	const facts = {
		period: data.p.label,
		totals: data.totals,
		campaigns: data.email.campaigns.map((c) => ({
			name: c.name,
			sent: c.sent,
			new_leads: c.newLeads,
			replies: c.replies,
			bounced: c.bounced,
			leads_left: c.leadsLeft,
			days_left: c.daysLeft,
			variants_last_7_days: c.steps.map((s) => ({
				step: s.step,
				variants: s.variants.map((v) => ({ v: v.label, sent: v.sent, replies: v.replies })),
			})),
		})),
		inbox_problems: data.email.accounts.filter((a) => a.problem).map((a) => `${a.email}: ${a.problem}`),
		inbox_bounces: data.email.accounts.filter((a) => a.bounced > 0).map((a) => `${a.email}: ${a.bounced} of ${a.sent}`),
		unused_capacity: data.totals.capacity * data.p.days - (data.totals.inboxSent || data.totals.sent),
		linkedin: data.li.campaigns,
	};
	const res = await fetch(CLAUDE_URL, {
		method: 'POST',
		headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
		body: JSON.stringify({
			model: env.QUERY_MODEL || env.CLAUDE_MODEL,
			max_tokens: 600,
			system:
				"You review a cold outreach team's daily numbers and give 3 short, practical actions for today. Plain simple English a busy person reads in 10 seconds. Each action max 20 words, starts with a verb, names the exact campaign, variant or inbox, and uses only the numbers given. Do not invent numbers. Ignore variant differences when sent is under 20. If everything looks fine, say what to keep doing. Return ONLY a JSON array of 3 strings.",
			messages: [{ role: 'user', content: JSON.stringify(facts).slice(0, 30000) }],
		}),
	});
	if (!res.ok) throw new Error(`Claude ${res.status}`);
	const t = ((await res.json()).content || [])
		.filter((x) => x.type === 'text')
		.map((x) => x.text)
		.join('');
	const a = t.indexOf('['),
		b = t.lastIndexOf(']');
	const list = JSON.parse(t.slice(a, b + 1));
	return list
		.map((x) => String(x))
		.filter(Boolean)
		.slice(0, 4);
}

function buildMessage(data, esc) {
	const { p, email, li, totals, bookings, tips } = data;
	const blocks = [];
	const sec = (text) => blocks.push({ type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2990) } });
	const date = new Date(p.to).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
	blocks.push({ type: 'header', text: { type: 'plain_text', text: `Daily Outbound Report · ${date}` } });
	blocks.push({
		type: 'context',
		elements: [{ type: 'mrkdwn', text: `Numbers for *${p.label}*${p.days > 1 ? ` (${p.start} to ${p.end})` : ` (${p.end})`}` }],
	});

	const bounceRate = totals.sent ? totals.bounced / totals.sent : 0;
	sec(
		[
			'*Overview*',
			`• 📧 Emails sent *${fmt(totals.sent)}* · sending capacity used ${pct(totals.inboxSent || totals.sent, totals.capacity * p.days)} (limit ${fmt(totals.capacity)} a day)`,
			`• 🆕 New leads contacted *${fmt(totals.newLeads)}* · follow ups ${fmt(Math.max(0, totals.sent - totals.newLeads))}`,
			`• 💬 Replies *${fmt(totals.replies)}*${totals.opportunities ? ` · ${fmt(totals.opportunities)} marked interested` : ''}${totals.autoReplies ? ` · ${fmt(totals.autoReplies)} auto replies` : ''}`,
			`• ${bounceRate > 0.03 ? '🔴' : '🟢'} Bounces *${fmt(totals.bounced)}* (${pct(totals.bounced, totals.sent)})`,
			li.campaigns.length
				? `• 🔗 LinkedIn ${li.campaigns.some((c) => c.delta) ? `*${fmt(totals.liSent)}* connection requests · ${fmt(totals.liAccepted)} accepted · ${fmt(totals.liReplies)} replies` : 'totals below (daily numbers start tomorrow)'}`
				: '',
			`• 📅 Calls booked *${fmt(bookings.booked)}*${bookings.canceled ? ` · ${bookings.canceled} cancelled` : ''}${bookings.noShows ? ` · ${bookings.noShows} no show` : ''}`,
		]
			.filter(Boolean)
			.join('\n'),
	);

	const alerts = [];
	for (const a of email.accounts.filter((x) => x.problem)) alerts.push(`• *${esc(a.email)}* ${esc(a.problem)}`);
	for (const a of email.accounts.filter((x) => x.sent >= 10 && x.bounced / x.sent > 0.03))
		alerts.push(`• *${esc(a.email)}* bounced ${a.bounced} of ${a.sent} (${pct(a.bounced, a.sent)})`);
	for (const c of email.campaigns.filter((x) => x.daysLeft !== null && x.daysLeft <= 5))
		alerts.push(`• *${esc(c.name)}* runs out of new leads in about ${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'}`);
	for (const c of email.campaigns.filter((x) => x.leadsLeft === 0 && x.leadsTotal > 0))
		alerts.push(`• *${esc(c.name)}* has no new leads left, only follow ups are going out`);
	for (const a of li.accounts.filter((x) => x.disabled || !/loggedin/i.test(x.state)))
		alerts.push(
			`• LinkedIn *${esc(a.name)}* is ${
				a.disabled
					? 'disabled'
					: esc(
							String(a.state || 'logged out')
								.replace(/([a-z])([A-Z])/g, '$1 $2')
								.toLowerCase(),
						)
			}, log it back in to Aimfox`,
		);
	if (totals.capacity && (totals.inboxSent || totals.sent) < totals.capacity * p.days * 0.5)
		alerts.push(`• Only ${pct(totals.inboxSent || totals.sent, totals.capacity * p.days)} of sending capacity used`);
	if (alerts.length) sec(`* Needs attention*\n${alerts.slice(0, 12).join('\n')}`);
	else sec('* Nothing needs attention today*');

	if (email.campaigns.length) {
		blocks.push({ type: 'divider' });
		sec('* mail campaigns*');
		for (const c of email.campaigns) {
			const level = c.sent >= 10 && c.bounced / c.sent > 0.03 ? 'red' : c.daysLeft !== null && c.daysLeft <= 5 ? 'amber' : 'green';
			const lines = [
				`${dot(level)} *${esc(c.name)}*`,
				`• Sent ${fmt(c.sent)} · new leads ${fmt(c.newLeads)} · replies ${fmt(c.replies)} · bounced ${fmt(c.bounced)}${c.unsub ? ` · unsubscribed ${fmt(c.unsub)}` : ''}`,
				`• Leads left ${fmt(c.leadsLeft)} of ${fmt(c.leadsTotal)}${c.daysLeft !== null ? ` (about ${c.daysLeft} days at this pace)` : ''}`,
			];
			const ranked = [];
			for (const s of c.steps) {
				const usable = s.variants.filter((v) => v.sent >= MIN_SENT_FOR_RATE);
				if (usable.length < 2) continue;
				const best = [...usable].sort((a, b) => b.replies / b.sent - a.replies / a.sent)[0];
				if (!best.replies) continue;
				ranked.push(
					`   Step ${s.step}: best is ${esc(best.label)} with ${best.replies} repl${best.replies === 1 ? 'y' : 'ies'} from ${best.sent} (${pct(best.replies, best.sent)})`,
				);
			}
			if (ranked.length) lines.push(`• Best variants (last 7 days)\n${ranked.slice(0, 4).join('\n')}`);
			else if (c.steps.length) lines.push('• Variants: not enough replies yet to pick a winner');
			sec(lines.join('\n'));
		}
	}

	blocks.push({ type: 'divider' });
	const healthy = email.accounts.filter((a) => !a.problem).length;
	const inUse = email.accounts.filter((a) => a.inUse);
	const idle = email.accounts.filter((a) => !a.inUse && a.status === 1);
	const lowest = [...email.accounts]
		.filter((a) => a.score !== undefined)
		.sort((a, b) => a.score - b.score)
		.slice(0, 3);
	const domains = (list) => [...new Set(list.map((a) => String(a.email).split('@')[1]))].join(', ');
	sec(
		[
			'*Inbox health*',
			`• ${healthy} of ${email.accounts.length} inboxes healthy${email.accounts.length - healthy ? ` · ${email.accounts.length - healthy} need a look (listed above)` : ''}`,
			`• ${inUse.length} sending in active campaigns · daily limit ${fmt(totals.capacity)} emails`,
			idle.length ? `• ${idle.length} healthy inboxes not in any active campaign (${esc(domains(idle))})` : '',
			lowest.length
				? `• Lowest warmup ${lowest.map((a) => `${esc(a.email.split('@')[0])}@${esc(a.email.split('@')[1])} ${a.score}%`).join(' · ')}`
				: '',
		]
			.filter(Boolean)
			.join('\n'),
	);

	if (li.error || li.campaigns.length) {
		const lines = ['*🔗 LinkedIn (Aimfox)*'];
		if (li.error) lines.push(`• Could not read Aimfox (${esc(li.error)})`);
		for (const c of li.campaigns) {
			if (c.error) {
				lines.push(`• *${esc(c.name)}* could not load (${esc(c.error)})`);
				continue;
			}
			const t = c.total;
			lines.push(
				`• *${esc(c.name)}*${c.delta ? ` · today ${fmt(c.delta.sent)} requests, ${fmt(c.delta.accepted)} accepted, ${fmt(c.delta.replies)} replies` : ''}`,
			);
			lines.push(
				`   Total ${fmt(t.sent)} requests · ${fmt(t.accepted)} accepted (${pct(t.accepted, t.sent)}) · ${fmt(t.replies)} replies (${pct(t.replies, t.accepted)} of accepted)`,
			);
		}
		if (!li.campaigns.length && !li.error) lines.push('• No active LinkedIn campaigns');
		sec(lines.join('\n'));
	}

	if (tips?.length) {
		blocks.push({ type: 'divider' });
		sec(`*💡 What to do today*\n${tips.map((t, i) => `${i + 1}. ${esc(t)}`).join('\n')}`);
	}
	const errs = [...email.errors];
	if (errs.length)
		blocks.push({
			type: 'context',
			elements: [{ type: 'mrkdwn', text: `Some numbers could not load: ${esc(errs.slice(0, 3).join('; ')).slice(0, 500)}` }],
		});
	return { text: `Daily Outbound Report · ${date}`, blocks: blocks.slice(0, 49) };
}

export async function runDailyReport(env, deps, opts = {}) {
	const p = period(opts.now ? Date.parse(opts.now) : Date.now());
	const [email, li, bookings] = await Promise.all([
		collectEmail(env, p),
		collectLinkedin(env),
		bookingStats(env, p.from, p.to).catch(() => ({ booked: 0, canceled: 0, noShows: 0 })),
	]);
	const sum = (f) => email.campaigns.reduce((s, c) => s + n(c[f]), 0);
	const liSum = (f) => li.campaigns.reduce((s, c) => s + n(c.delta?.[f]), 0);
	const totals = {
		sent: sum('sent'),
		newLeads: sum('newLeads'),
		replies: sum('replies'),
		autoReplies: sum('autoReplies'),
		bounced: sum('bounced'),
		opportunities: sum('opportunities'),
		capacity: email.accounts.filter((a) => a.status === 1 && a.inUse).reduce((s, a) => s + a.limit, 0),
		inboxSent: email.accounts.reduce((s, a) => s + a.sent, 0),
		liSent: liSum('sent'),
		liAccepted: liSum('accepted'),
		liReplies: liSum('replies'),
	};
	const data = { p, email, li, totals, bookings, tips: [] };
	try {
		data.tips = await improvements(env, data);
	} catch (err) {
		console.warn(`Daily report tips failed: ${err.message}`);
	}
	const msg = buildMessage(data, deps.esc);
	if (opts.dry)
		return {
			dry: true,
			...msg,
			data: { totals, campaigns: email.campaigns.length, inboxes: email.accounts.length, linkedin: li.campaigns.length },
		};
	const channel = env.DAILY_REPORT_CHANNEL || env.SLACK_REPORT_CHANNEL || env.SLACK_REPLIES_CHANNEL;
	await deps.slackPost(env, channel, { ...msg, unfurl_links: false });
	return { posted: true, channel, totals };
}

export async function handleDailyReportRoute(env, url, deps) {
	if (url.searchParams.get('key') !== env.RUN_SECRET) return new Response('unauthorized', { status: 401 });
	try {
		return Response.json(
			await runDailyReport(env, deps, { dry: url.searchParams.get('dry') === '1', now: url.searchParams.get('date') || '' }),
		);
	} catch (err) {
		return Response.json({ error: err.message }, { status: 500 });
	}
}
