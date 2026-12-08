import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropicRateLimitHeaders } from "../src/rate-limit.ts";
import { createHooks, expandHook, quotaLimit, quotaVars, toHooks, type HookSettings } from "../src/hooks.ts";

// 2027-01-15 08:24:00 local time, so local clock times are predictable from the Date API.
const NOW = new Date(2027, 0, 15, 8, 24, 0).getTime();
const at = (h: number, m: number, s = 0, dayOffset = 0) => new Date(2027, 0, 15 + dayOffset, h, m, s).getTime() / 1000;
const hhmm = (sec: number) => { const d = new Date(Math.ceil(sec * 1000 / 60_000) * 60_000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

const info = (over: any = {}) => ({
	status: "rejected", resetsAt: at(10, 30), rateLimitType: "five_hour",
	unifiedWindows: { five_hour: { utilization: 1, resetsAt: at(10, 30), status: "rejected" }, seven_day: { utilization: 0.6, resetsAt: at(9, 0, 0, 3), status: "allowed" } },
	...over,
});
const headers = (over: any = {}) => anthropicRateLimitHeaders(info(over));
const hooks = (...quotaLimit: any[]): HookSettings => ({ quotaLimit, ignored: 0 });

test("toHooks: missing, empty or malformed config means no hooks (opt-in)", () => {
	assert.deepEqual(toHooks({}), { quotaLimit: [], ignored: 0 });
	assert.deepEqual(toHooks({ hooks: [] }), { quotaLimit: [], ignored: 0 });
	assert.deepEqual(toHooks({ hooks: { quotaLimit: "x" } }), { quotaLimit: [], ignored: 0 });
});

test("toHooks: keeps Pi commands with an optional 5h/7d window and counts every other entry as ignored", () => {
	const h = toHooks({ hooks: { quotaLimit: [
		{ window: "5h", run: "/mox {resetTime} continúa" },
		{ run: "  /mox {resetIn} sigue  " },
		{ window: "7d", run: "/mox {resetIn} semana" },
		{ window: "1h", run: "/mox 10:00 x" },
		{ run: "echo hi" },
		{ run: "" },
		{ window: "5h" },
		"/mox 10:00 x",
	] } });
	assert.deepEqual(h.quotaLimit, [
		{ window: "5h", run: "/mox {resetTime} continúa" },
		{ run: "/mox {resetIn} sigue" },
		{ window: "7d", run: "/mox {resetIn} semana" },
	]);
	assert.equal(h.ignored, 5);
});

test("quotaLimit: a rejected 5h window gives its own reset", () => {
	assert.deepEqual(quotaLimit(headers(), NOW), { window: "5h", windows: ["5h"], resetsAt: at(10, 30) });
});

test("quotaLimit: no event at the warning, when allowed, without a reset time, or with a reset already past", () => {
	assert.equal(quotaLimit(headers({ status: "allowed_warning" }), NOW), undefined);
	assert.equal(quotaLimit(headers({ status: "allowed" }), NOW), undefined);
	assert.equal(quotaLimit({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-representative-claim": "five_hour" }, NOW), undefined);
	assert.equal(quotaLimit(headers({ resetsAt: at(8, 0), unifiedWindows: { five_hour: { resetsAt: at(8, 0), status: "rejected" } } }), NOW), undefined);
	assert.equal(quotaLimit({}, NOW), undefined);
});

test("quotaLimit: both windows exhausted → the latest reset, the window that blocks", () => {
	const e = quotaLimit(headers({ unifiedWindows: { five_hour: { resetsAt: at(10, 30), status: "rejected" }, seven_day: { resetsAt: at(9, 0, 0, 3), status: "rejected" } } }), NOW);
	assert.deepEqual(e, { window: "7d", windows: ["5h", "7d"], resetsAt: at(9, 0, 0, 3) });
});

test("quotaLimit: without per-window statuses the claim names the window and the overall reset is used", () => {
	assert.deepEqual(quotaLimit(anthropicRateLimitHeaders({ status: "rejected", resetsAt: at(10, 30), rateLimitType: "five_hour" }), NOW), { window: "5h", windows: ["5h"], resetsAt: at(10, 30) });
	assert.deepEqual(quotaLimit(anthropicRateLimitHeaders({ status: "rejected", resetsAt: at(9, 0, 0, 3), rateLimitType: "seven_day_opus" }), NOW), { window: "7d", windows: ["7d"], resetsAt: at(9, 0, 0, 3) });
	assert.equal(quotaLimit(anthropicRateLimitHeaders({ status: "rejected", resetsAt: at(10, 30), rateLimitType: "overage" }), NOW), undefined);
});

test("quotaVars: HH:MM rounded up to the minute, +XhYm until then, the window and ISO time", () => {
	const v = quotaVars({ window: "5h", windows: ["5h"], resetsAt: at(10, 29, 30) }, NOW);
	assert.equal(v.resetTime, hhmm(at(10, 29, 30)));
	assert.equal(v.resetTime, "10:30");
	assert.equal(v.resetIn, "+2h6m");
	assert.equal(v.window, "5h");
	assert.equal(v.resetIso, new Date(at(10, 29, 30) * 1000).toISOString());
	assert.equal(quotaVars({ window: "5h", windows: ["5h"], resetsAt: at(10, 24) }, NOW).resetIn, "+2h");
	assert.equal(quotaVars({ window: "5h", windows: ["5h"], resetsAt: at(9, 0) }, NOW).resetIn, "+36m");
	assert.equal(quotaVars({ window: "5h", windows: ["5h"], resetsAt: at(8, 24, 10) }, NOW).resetIn, "+1m");
	assert.equal(quotaVars({ window: "7d", windows: ["7d"], resetsAt: at(9, 0, 0, 3) }, NOW).resetIn, "+72h36m");
});

test("expandHook: replaces every known variable, leaves unknown braces alone", () => {
	const v = quotaVars({ window: "5h", windows: ["5h"], resetsAt: at(10, 30) }, NOW);
	assert.equal(expandHook("/mox {resetTime} {window} {resetTime} {other}", v), "/mox 10:30 5h 10:30 {other}");
	assert.equal(expandHook("/mox {resetIn} x {resetIso}", v), `/mox +2h6m x ${v.resetIso}`);
});

function setup(settings: HookSettings, now = () => NOW) {
	const sent: any[] = [], emitted: any[] = [], notes: any[] = [];
	let failSend: Error | undefined;
	const h = createHooks({
		hooks: () => settings, now,
		send: (text) => { sent.push(text); if (failSend) throw failSend; },
		emit: (name, data) => emitted.push([name, data]),
	});
	const ctx = { ui: { notify: (...a: any[]) => notes.push(a) } };
	return { h, sent, emitted, notes, ctx, failWith: (e: Error) => { failSend = e; } };
}

test("hooks run only when the Pi run settles, once per reset, filtered by window", () => {
	const s = setup(hooks({ window: "5h", run: "/mox {resetTime} continúa" }, { window: "7d", run: "/mox {resetIn} semana" }, { run: "/mox {resetIn} cualquiera" }));
	s.h.observe(headers());
	s.h.observe(headers());
	assert.deepEqual(s.sent, [], "nothing runs while the turn is still streaming");
	s.h.settled(s.ctx);
	assert.deepEqual(s.sent, ["/mox 10:30 continúa", "/mox +2h6m cualquiera"]);
	assert.deepEqual(s.emitted, [["claude-relay:quota", { event: "quotaLimit", window: "5h", windows: ["5h"], resetsAt: at(10, 30), resetTime: "10:30", resetIn: "+2h6m", resetIso: new Date(at(10, 30) * 1000).toISOString() }]]);
	// Same reset reported again (claude repeats the rejected event): no second run.
	s.h.observe(headers());
	s.h.settled(s.ctx);
	assert.equal(s.sent.length, 2);
	assert.equal(s.emitted.length, 1);
	assert.deepEqual(s.notes, []);
});

test("both windows exhausted: every hook naming either window runs once with the latest reset", () => {
	const s = setup(hooks({ window: "5h", run: "/mox {resetIn} a {window}" }, { window: "7d", run: "/mox {resetIn} b {window}" }));
	s.h.observe(headers({ unifiedWindows: { five_hour: { resetsAt: at(10, 30), status: "rejected" }, seven_day: { resetsAt: at(9, 0, 0, 3), status: "rejected" } } }));
	s.h.settled(s.ctx);
	assert.deepEqual(s.sent, ["/mox +72h36m a 7d", "/mox +72h36m b 7d"]);
	assert.equal(s.emitted.length, 1);
});

test("a later allowed status, a settle without a limit, or a reset that passed before the settle run nothing", () => {
	const s = setup(hooks({ run: "/mox {resetTime} x" }));
	s.h.settled(s.ctx);
	s.h.observe(headers());
	s.h.observe(headers({ status: "allowed", unifiedWindows: { five_hour: { resetsAt: at(10, 30), status: "allowed" } } }));
	s.h.settled(s.ctx);
	let now = NOW;
	const late = setup(hooks({ run: "/mox {resetTime} x" }), () => now);
	late.h.observe(headers());
	now = at(10, 31) * 1000;
	late.h.settled(late.ctx);
	assert.deepEqual([...s.sent, ...late.sent], []);
	assert.deepEqual([...s.emitted, ...late.emitted], []);
});

test("a new reset after the quota came back runs the hooks again", () => {
	const s = setup(hooks({ run: "/mox {resetTime} x" }));
	s.h.observe(headers());
	s.h.settled(s.ctx);
	s.h.observe(headers({ resetsAt: at(15, 30), unifiedWindows: { five_hour: { resetsAt: at(15, 30), status: "rejected" } } }));
	s.h.settled(s.ctx);
	assert.deepEqual(s.sent, ["/mox 10:30 x", "/mox 15:30 x"]);
});

test("without hooks the event is still emitted on pi.events and nothing is sent", () => {
	const s = setup(hooks());
	s.h.observe(headers());
	s.h.settled(s.ctx);
	assert.deepEqual(s.sent, []);
	assert.equal(s.emitted.length, 1);
});

test("a failing hook is reported as a warning and never stops the other hooks", () => {
	const s = setup(hooks({ run: "/mox {resetTime} a" }, { run: "/mox {resetTime} b" }));
	s.failWith(new Error("boom"));
	s.h.observe(headers());
	assert.doesNotThrow(() => s.h.settled(s.ctx));
	assert.deepEqual(s.sent, ["/mox 10:30 a", "/mox 10:30 b"]);
	assert.deepEqual(s.notes, [
		["Claude relay hook failed (quotaLimit: /mox 10:30 a): boom", "warning"],
		["Claude relay hook failed (quotaLimit: /mox 10:30 b): boom", "warning"],
	]);
});

test("a rejected promise from send is reported, never thrown", async () => {
	const notes: any[] = [];
	const h = createHooks({ hooks: () => hooks({ run: "/mox {resetTime} a" }), now: () => NOW, send: () => Promise.reject(new Error("later")), emit: () => {} });
	h.observe(headers());
	h.settled({ ui: { notify: (...a: any[]) => notes.push(a) } });
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(notes, [["Claude relay hook failed (quotaLimit: /mox 10:30 a): later", "warning"]]);
});

test("a throwing pi.events listener never stops the hooks", () => {
	const sent: string[] = [];
	const h = createHooks({ hooks: () => hooks({ run: "/mox {resetTime} a" }), now: () => NOW, send: (t) => { sent.push(t); }, emit: () => { throw new Error("listener"); } });
	h.observe(headers());
	assert.doesNotThrow(() => h.settled({}));
	assert.deepEqual(sent, ["/mox 10:30 a"]);
});

test("list: configured hooks, none, and ignored entries", () => {
	assert.equal(setup(hooks()).h.list(), "Claude relay hooks: none configured (add \"hooks\": { \"quotaLimit\": [...] } to claude-relay-settings.json)");
	const s = setup({ quotaLimit: [{ window: "5h", run: "/mox {resetTime} continúa" }, { run: "/mox {resetIn} x" }], ignored: 1 });
	assert.equal(s.h.list(), [
		"Claude relay hooks:",
		"quotaLimit (5h): /mox {resetTime} continúa",
		"quotaLimit (5h, 7d): /mox {resetIn} x",
		"1 invalid quotaLimit entry ignored (run must be a Pi command starting with /, window 5h or 7d)",
	].join("\n"));
});

test("test: a dry run with the last reset seen per window, or a sample reset; nothing is sent or emitted", () => {
	const s = setup(hooks({ window: "5h", run: "/mox {resetTime} continúa" }, { window: "7d", run: "/mox {resetIn} semana" }));
	s.h.observe(headers({ status: "allowed", unifiedWindows: { five_hour: { resetsAt: at(10, 30), status: "allowed" } } }));
	assert.equal(s.h.test(), [
		"Claude relay hooks test (dry run, nothing is run):",
		"quotaLimit (5h): /mox 10:30 continúa",
		"quotaLimit (7d): /mox +168h semana",
	].join("\n"));
	assert.equal(setup(hooks()).h.test(), "Claude relay hooks: none configured (add \"hooks\": { \"quotaLimit\": [...] } to claude-relay-settings.json)");
	assert.deepEqual(s.sent, []);
	assert.deepEqual(s.emitted, []);
});

test("preview: the dry-run line of one hook, the same text hooks test shows for it", () => {
	const h = createHooks({ hooks: () => hooks({ window: "7d", run: "/mox {resetIn} {window}" }, { run: "/mox {resetTime}" }), send: () => {}, now: () => NOW });
	assert.equal(h.preview({ window: "7d", run: "/mox {resetIn} {window}" }), "quotaLimit (7d): /mox +168h 7d");
	assert.equal(h.preview({ run: "/mox {resetTime}" }), "quotaLimit (5h): /mox 13:24\nquotaLimit (7d): /mox 08:24");
	assert.deepEqual(h.test().split("\n").slice(1), ["quotaLimit (7d): /mox +168h 7d", "quotaLimit (5h): /mox 13:24", "quotaLimit (7d): /mox 08:24"]);
});

test("a hook without window previews both windows, each with its own last seen reset or sample; a hook with a window previews only it", () => {
	const s = setup(hooks({ run: "/mox {resetTime} {window}" }, { window: "5h", run: "/five" }));
	assert.equal(s.h.test(), [
		"Claude relay hooks test (dry run, nothing is run):",
		"quotaLimit (5h): /mox 13:24 5h",
		"quotaLimit (7d): /mox 08:24 7d",
		"quotaLimit (5h): /five",
	].join("\n"));
	s.h.observe(headers({ status: "allowed", unifiedWindows: { five_hour: { resetsAt: at(10, 30), status: "allowed" }, seven_day: { resetsAt: at(20, 15), status: "allowed" } } }));
	assert.equal(s.h.preview({ run: "/mox {resetTime} {window}" }), "quotaLimit (5h): /mox 10:30 5h\nquotaLimit (7d): /mox 20:15 7d");
	assert.equal(s.h.preview({ window: "7d", run: "/mox {resetTime}" }), "quotaLimit (7d): /mox 20:15");
});
