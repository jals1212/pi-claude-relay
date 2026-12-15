import { test } from "node:test";
import assert from "node:assert/strict";
import { paint } from "../src/footer-color.ts";
import { anthropicRateLimitHeaders, describeRateLimitHeaders, createRateLimitHandler, retryableRateLimitMessage, LABEL_PREFIX } from "../src/rate-limit.ts";

const NOW = 1_800_000_000_000;
const info = (over: any = {}) => ({
	status: "allowed", resetsAt: NOW / 1000 + 2 * 3600 + 5 * 60, rateLimitType: "five_hour", overageStatus: "rejected", isUsingOverage: false,
	unifiedWindows: { five_hour: { utilization: 0.14, resetsAt: NOW / 1000 + 7500, status: "allowed" }, seven_day: { utilization: 0.5, resetsAt: NOW / 1000 + 200_000, status: "allowed" } },
	...over,
});

test("claude's rate_limit_info maps to Anthropic's anthropic-ratelimit-unified-* headers", () => {
	const h = anthropicRateLimitHeaders(info());
	assert.deepEqual(h, {
		"anthropic-ratelimit-unified-status": "allowed",
		"anthropic-ratelimit-unified-reset": String(NOW / 1000 + 7500),
		"anthropic-ratelimit-unified-representative-claim": "five_hour",
		"anthropic-ratelimit-unified-overage-status": "rejected",
		"anthropic-ratelimit-unified-5h-utilization": "0.14",
		"anthropic-ratelimit-unified-5h-reset": String(NOW / 1000 + 7500),
		"anthropic-ratelimit-unified-5h-status": "allowed",
		"anthropic-ratelimit-unified-7d-utilization": "0.5",
		"anthropic-ratelimit-unified-7d-reset": String(NOW / 1000 + 200_000),
		"anthropic-ratelimit-unified-7d-status": "allowed",
	});
});

test("headers tolerate a minimal info and ignore garbage", () => {
	assert.deepEqual(anthropicRateLimitHeaders({ status: "rejected", resetsAt: 9 }), { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": "9" });
	assert.deepEqual(anthropicRateLimitHeaders(undefined), {});
	assert.deepEqual(anthropicRateLimitHeaders("x"), {});
});

test("allowed: short footer with utilization, no notification", () => {
	const d = describeRateLimitHeaders(anthropicRateLimitHeaders(info()), NOW)!;
	assert.equal(d.severity, "ok");
	assert.equal(d.footer, "Claude 5h 14% (resets in 2h 5m) · 7d 50% (resets in 2d 7h)");
	assert.equal(d.message, undefined);
});

test("allowed without utilization: footer is just ok", () => {
	const d = describeRateLimitHeaders({ "anthropic-ratelimit-unified-status": "allowed" }, NOW)!;
	assert.equal(d.footer, "Claude ok");
});

test("allowed_warning: warning message with window, utilization and reset time", () => {
	const d = describeRateLimitHeaders(anthropicRateLimitHeaders(info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.91, resetsAt: NOW / 1000 + 2400, status: "allowed_warning" } }, resetsAt: NOW / 1000 + 2400 })), NOW)!;
	assert.equal(d.severity, "warning");
	assert.match(d.footer, /^Claude 5h 91% \(resets in 40m\)$/);
	assert.match(d.message!, /^Claude usage warning \(5-hour window\): 91% used\. Resets in 40m \(.+\)\.$/);
});

test("every window shows its own reset time; a window without one shows none; the overall reset is only a fallback", () => {
	const d = describeRateLimitHeaders(anthropicRateLimitHeaders(info({ unifiedWindows: { five_hour: { utilization: 0.63, resetsAt: NOW / 1000 + 52 * 60 }, seven_day: { utilization: 0.74 } } })), NOW)!;
	assert.equal(d.footer, "Claude 5h 63% (resets in 52m) · 7d 74%");
	const w = describeRateLimitHeaders(anthropicRateLimitHeaders(info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.91 } }, resetsAt: NOW / 1000 + 2400 })), NOW)!;
	assert.equal(w.footer, "Claude 5h 91% · resets in 40m");
});

test("refresh recomputes the reset times from the current clock", () => {
	const clock = { now: NOW };
	const handle = createRateLimitHandler({ now: () => clock.now });
	const { status, ctx } = fakeCtx();
	handle(evOf(info()), ctx);
	clock.now = NOW + 60 * 60_000;
	handle.refresh(ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", "Claude 5h 14% (resets in 1h 5m) · 7d 50% (resets in 2d 6h)"]);
});

test("rejected: error message and footer with reset", () => {
	const d = describeRateLimitHeaders(anthropicRateLimitHeaders({ status: "rejected", resetsAt: NOW / 1000 + 7500, rateLimitType: "seven_day_opus" }), NOW)!;
	assert.equal(d.severity, "error");
	assert.equal(d.footer, "Claude limit reached · resets in 2h 5m");
	assert.match(d.message!, /^Claude usage limit reached \(7-day Opus window\)\. Resets in 2h 5m \(.+\)\./);
});

test("no unified status header: nothing to describe", () => {
	assert.equal(describeRateLimitHeaders({ "content-type": "x" }, NOW), undefined);
});

function fakeCtx() {
	const status: [string, string | undefined][] = [];
	const notes: [string, string | undefined][] = [];
	return { status, notes, ctx: { ui: { setStatus: (k: string, v?: string) => status.push([k, v]), notify: (m: string, t?: string) => notes.push([m, t]) } } as any };
}

test("handler sets the footer on every response and notifies only for non-allowed states, once per distinct state", () => {
	const handle = createRateLimitHandler({ now: () => NOW });
	const { status, notes, ctx } = fakeCtx();
	const ev = (i: any, code = 200) => ({ status: code, headers: anthropicRateLimitHeaders(i) });
	handle(ev(info()), ctx);
	assert.deepEqual(notes, []);
	assert.deepEqual(status, [["claude-relay", "Claude 5h 14% (resets in 2h 5m) · 7d 50% (resets in 2d 7h)"]]);
	handle(ev(info({ status: "allowed_warning" })), ctx);
	handle(ev(info({ status: "allowed_warning" })), ctx);
	assert.equal(notes.length, 1);
	assert.equal(notes[0][1], "warning");
	handle(ev(info({ status: "rejected" }), 429), ctx);
	assert.equal(notes.length, 2);
	assert.equal(notes[1][1], "error");
	assert.equal(status.length, 4);
});

test("notification switches: each pop-up can be turned off independently; footer and the other pop-up are unaffected", () => {
	const ev = (i: any, code = 200) => ({ status: code, headers: anthropicRateLimitHeaders(i) });
	const run = (n: { warning: boolean; limit: boolean }) => {
		const handle = createRateLimitHandler({ now: () => NOW, notifications: () => n });
		const { status, notes, ctx } = fakeCtx();
		handle(ev(info({ status: "allowed_warning" })), ctx);
		handle(ev(info({ status: "rejected" }), 429), ctx);
		return { status, notes };
	};
	let r = run({ warning: false, limit: true });
	assert.deepEqual(r.notes.map((n) => n[1]), ["error"]);
	assert.equal(r.status.length, 2);
	assert.match(r.status[1][1], /^Claude limit reached/);
	r = run({ warning: true, limit: false });
	assert.deepEqual(r.notes.map((n) => n[1]), ["warning"]);
	assert.equal(r.status.length, 2);
	r = run({ warning: false, limit: false });
	assert.deepEqual(r.notes, []);
	assert.equal(r.status.length, 2);
	r = run({ warning: true, limit: true });
	assert.deepEqual(r.notes.map((n) => n[1]), ["warning", "error"]);
});

test("notification switches are read on every response, and a muted state is notified once re-enabled", () => {
	const n = { warning: false, limit: true };
	const handle = createRateLimitHandler({ now: () => NOW, notifications: () => n });
	const { notes, ctx } = fakeCtx();
	const warn = { status: 200, headers: anthropicRateLimitHeaders(info({ status: "allowed_warning" })) };
	handle(warn, ctx);
	assert.deepEqual(notes, []);
	n.warning = true;
	handle(warn, ctx);
	assert.equal(notes.length, 1);
});

test("handler ignores responses without Anthropic unified headers and never throws on a missing ui", () => {
	const handle = createRateLimitHandler({ now: () => NOW });
	const { status, ctx } = fakeCtx();
	handle({ status: 200, headers: { "x-other": "1" } }, ctx);
	assert.deepEqual(status, []);
	assert.doesNotThrow(() => handle({ status: 200, headers: anthropicRateLimitHeaders(info({ status: "rejected" })) }, {} as any));
});

test("retryableRateLimitMessage: 429/rate limit text is kept as is", () => {
	assert.equal(retryableRateLimitMessage("API Error: 429 rate limited", {}), "API Error: 429 rate limited");
	assert.equal(retryableRateLimitMessage("Rate limit reached", {}), "Rate limit reached");
});

test("retryableRateLimitMessage: a structured 429 gains a '429 rate limit' prefix Pi's retry classifier matches", () => {
	assert.equal(retryableRateLimitMessage("Something odd", { api_error_status: 429 }), "429 rate limit: Something odd");
	assert.equal(retryableRateLimitMessage("Limit reached", {}), "429 rate limit: Limit reached");
});

// Pi's classifier (pi-ai utils/retry.js) refuses to retry errors that match its non-retryable quota patterns, `quota exceeded` among them.
const PI_NON_RETRYABLE_QUOTA = /quota exceeded/i;

test("retryableRateLimitMessage: an exhausted usage window is worded as a quota error Pi does not retry", () => {
	const cases: [string, { api_error_status?: unknown }, string | undefined][] = [
		["You've hit your 5-hour limit · resets 1:10am (America/Santo_Domingo)", { api_error_status: 429 }, undefined],
		["You've hit your weekly limit · resets Nov 17, 3am (America/Santo_Domingo)", {}, undefined],
		["You've hit your limit · resets 5pm", {}, undefined],
		["Claude usage limit reached", {}, undefined],
		["Overloaded", {}, "rejected"],
		["API Error: 429 rate limited", { api_error_status: 429 }, "rejected"],
	];
	for (const [text, result, status] of cases) {
		const out = retryableRateLimitMessage(text, result, status);
		assert.equal(out, `429 quota exceeded: ${text}`);
		assert.match(out, PI_NON_RETRYABLE_QUOTA);
	}
});

test("retryableRateLimitMessage: a transient account rate limit stays retryable", () => {
	const text = 'This request would exceed your account\'s rate limit. Please try again later.';
	assert.equal(retryableRateLimitMessage(text, { api_error_status: 429 }, "allowed"), text);
	assert.doesNotMatch(retryableRateLimitMessage("Something odd", { api_error_status: 429 }), PI_NON_RETRYABLE_QUOTA);
});

test("retryableRateLimitMessage: unrelated errors are untouched", () => {
	assert.equal(retryableRateLimitMessage("Invalid model", { api_error_status: 400 }), "Invalid model");
	assert.equal(retryableRateLimitMessage("Invalid model", {}, "allowed"), "Invalid model");
});

test("reset countdown: minutes, hours and minutes, then days and hours", () => {
	const footer = (secondsAhead: number) => describeRateLimitHeaders(anthropicRateLimitHeaders({ status: "rejected", resetsAt: NOW / 1000 + secondsAhead }), NOW)!.footer;
	assert.equal(footer(20), "Claude limit reached · resets in less than a minute");
	assert.equal(footer(45 * 60), "Claude limit reached · resets in 45m");
	assert.equal(footer(47 * 3600 + 59 * 60), "Claude limit reached · resets in 47h 59m");
	assert.equal(footer(48 * 3600), "Claude limit reached · resets in 2d");
	assert.equal(footer(4 * 86400 + 23 * 3600 + 40 * 60), "Claude limit reached · resets in 4d 23h");
	assert.equal(footer(4 * 86400 + 5 * 60), "Claude limit reached · resets in 4d");
});

// Footer colors (S7): Pi's theme, thresholds as in Pi's own footer (> 90 % error, > 70 % warning).
const fake = { fg: (c: string, t: string) => `<${c}>${t}</${c}>` };
const win = (five: number, seven: number, over: any = {}) => info({ unifiedWindows: { five_hour: { utilization: five, resetsAt: NOW / 1000 + 7500, status: "allowed" }, seven_day: { utilization: seven, resetsAt: NOW / 1000 + 200_000, status: "allowed" } }, ...over });
function footerWith(i: any, theme: any, now = NOW) {
	const status: any[] = [];
	createRateLimitHandler({ now: () => now })({ headers: anthropicRateLimitHeaders(i) }, { ui: { setStatus: (...a: any[]) => status.push(a), theme } } as any);
	return status;
}

test("allowed: each window is colored by its own utilization", () => {
	assert.deepEqual(footerWith(win(0.14, 0.5), fake), [["claude-relay", "Claude <success>5h 14%</success> (resets in 2h 5m) · <success>7d 50%</success> (resets in 2d 7h)"]]);
	assert.deepEqual(footerWith(win(0.14, 0.75), fake), [["claude-relay", "Claude <success>5h 14%</success> (resets in 2h 5m) · <warning>7d 75%</warning> (resets in 2d 7h)"]]);
	assert.deepEqual(footerWith(win(0.91, 0.5), fake), [["claude-relay", "Claude <error>5h 91%</error> (resets in 2h 5m) · <success>7d 50%</success> (resets in 2d 7h)"]]);
});

test("rejected: the whole footer is error; warning state: windows by utilization and resets-in as warning", () => {
	assert.deepEqual(footerWith({ status: "rejected", resetsAt: NOW / 1000 + 7500 }, fake), [["claude-relay", "<error>Claude limit reached · resets in 2h 5m</error>"]]);
	const w = info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.91, resetsAt: NOW / 1000 + 2400, status: "allowed_warning" } }, resetsAt: NOW / 1000 + 2400 });
	assert.deepEqual(footerWith(w, fake), [["claude-relay", "Claude <error>5h 91%</error> <warning>(resets in 40m)</warning>"]]);
});

test("no theme, a throwing theme, or a throwing theme getter: today's plain strings, nothing thrown", () => {
	assert.deepEqual(footerWith(win(0.14, 0.5), undefined), [["claude-relay", "Claude 5h 14% (resets in 2h 5m) · 7d 50% (resets in 2d 7h)"]]);
	assert.deepEqual(footerWith(win(0.14, 0.5), { fg() { throw new Error("boom"); } }), [["claude-relay", "Claude 5h 14% (resets in 2h 5m) · 7d 50% (resets in 2d 7h)"]]);
	const status: any[] = [];
	const ui = { setStatus: (...a: any[]) => status.push(a), get theme(): any { throw new Error("no theme"); } };
	createRateLimitHandler({ now: () => NOW })({ headers: anthropicRateLimitHeaders(win(0.14, 0.5)) }, { ui } as any);
	assert.deepEqual(status, [["claude-relay", "Claude 5h 14% (resets in 2h 5m) · 7d 50% (resets in 2d 7h)"]]);
	assert.deepEqual(footerWith({ status: "rejected", resetsAt: NOW / 1000 + 7500 }, undefined), [["claude-relay", "Claude limit reached · resets in 2h 5m"]]);
});

test("described footer stays plain text and exposes colored segments", () => {
	const d = describeRateLimitHeaders(anthropicRateLimitHeaders(win(0.14, 0.75)), NOW)!;
	assert.equal(d.footer, "Claude 5h 14% (resets in 2h 5m) · 7d 75% (resets in 2d 7h)");
	assert.equal(paint(d.segments, fake), "Claude <success>5h 14%</success> (resets in 2h 5m) · <warning>7d 75%</warning> (resets in 2d 7h)");
});

// --- usage status switch ---
const evOf = (i: any, code = 200) => ({ status: code, headers: anthropicRateLimitHeaders(i) });
const LOGIN = "✓ Claude relay · subscription";
const loginInto = (ctx: any) => ctx.ui.setStatus("claude-relay", LOGIN);

test("usage status off: the handler never writes the usage footer, but pop-ups still fire", () => {
	const handle = createRateLimitHandler({ now: () => NOW, usageStatus: () => false });
	const { status, notes, ctx } = fakeCtx();
	handle(evOf(info()), ctx);
	handle(evOf(info({ status: "allowed_warning" })), ctx);
	handle(evOf(info({ status: "rejected" }), 429), ctx);
	assert.deepEqual(status, []);
	assert.deepEqual(notes.map((n) => n[1]), ["warning", "error"]);
});

test("usage status is read on every response", () => {
	const on = { v: false };
	const handle = createRateLimitHandler({ now: () => NOW, usageStatus: () => on.v });
	const { status, ctx } = fakeCtx();
	handle(evOf(info()), ctx);
	assert.deepEqual(status, []);
	on.v = true;
	handle(evOf(info()), ctx);
	assert.deepEqual(status, [["claude-relay", "Claude 5h 14% (resets in 2h 5m) · 7d 50% (resets in 2d 7h)"]]);
});

test("refresh: turning usage off restores the login line; turning it back on shows the last usage seen, even if seen while off", () => {
	const on = { v: true };
	const handle = createRateLimitHandler({ now: () => NOW, usageStatus: () => on.v, login: loginInto });
	const { status, ctx } = fakeCtx();
	handle(evOf(info()), ctx);
	on.v = false;
	handle.refresh(ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", LOGIN]);
	handle(evOf(info({ unifiedWindows: { five_hour: { utilization: 0.2 }, seven_day: { utilization: 0.6 } } })), ctx); // seen while off
	assert.equal(status.length, 2, "nothing written while off");
	on.v = true;
	handle.refresh(ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", "Claude 5h 20% · 7d 60%"]);
});

test("refresh with usage on and none seen yet shows the login line; it paints with the ctx theme; it never throws", () => {
	const handle = createRateLimitHandler({ now: () => NOW, login: loginInto });
	const { status, ctx } = fakeCtx();
	handle.refresh(ctx);
	assert.deepEqual(status, [["claude-relay", LOGIN]]);
	const themed = { ui: { ...ctx.ui, theme: { fg: (c: string, t: string) => `<${c}>${t}</${c}>` } } } as any;
	handle(evOf(info()), ctx);
	status.length = 0;
	handle.refresh(themed);
	assert.match(status[0][1], /<success>5h 14%<\/success>/);
	assert.doesNotThrow(() => handle.refresh({} as any));
	assert.doesNotThrow(() => handle.refresh(undefined as any));
	assert.doesNotThrow(() => handle.refresh({ ui: { setStatus() { throw new Error("ui"); } } } as any));
	const off = createRateLimitHandler({ usageStatus: () => false, login() { throw new Error("login"); } });
	assert.doesNotThrow(() => off.refresh(ctx));
});

test("reset options: when always/near/never and format full/compact; warning colors the reset part; a reached limit always shows it", () => {
	const d = (i: any, when: any, format: any = "full") => describeRateLimitHeaders(anthropicRateLimitHeaders(i), NOW, { when, format })!;
	assert.equal(d(info(), "always", "compact").footer, "Claude 5h 14% ↻2h 5m · 7d 50% ↻2d 7h");
	assert.equal(d(info(), "always").footer, "Claude 5h 14% (resets in 2h 5m) · 7d 50% (resets in 2d 7h)");
	assert.equal(d(info(), "near").footer, "Claude 5h 14% · 7d 50%", "near: nothing while allowed");
	assert.equal(d(info(), "never").footer, "Claude 5h 14% · 7d 50%");
	const w = info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.91, resetsAt: NOW / 1000 + 2400 } }, resetsAt: NOW / 1000 + 2400 });
	assert.equal(paint(d(w, "near", "compact").segments, fake), "Claude <error>5h 91%</error> <warning>↻40m</warning>");
	assert.equal(d(w, "near").footer, "Claude 5h 91% (resets in 40m)");
	assert.equal(d(w, "never").footer, "Claude 5h 91%", "never: not even near a limit");
	const wNoWindowReset = info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.91 } }, resetsAt: NOW / 1000 + 2400 });
	assert.equal(d(wNoWindowReset, "near").footer, "Claude 5h 91% · resets in 40m", "the overall reset is the fallback");
	assert.equal(d(wNoWindowReset, "never").footer, "Claude 5h 91%");
	for (const when of ["always", "near", "never"]) assert.equal(d({ status: "rejected", resetsAt: NOW / 1000 + 7500 }, when).footer, "Claude limit reached · resets in 2h 5m");
});

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const hmm12 = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hourCycle: "h12" });

test("reset show clock-24h shows 00-23 hours; clock-12h shows 1-12 hours with the locale's day period, whatever the locale's default", () => {
	const evening = new Date(NOW); evening.setHours(17, 1, 0, 0);
	const midnight = new Date(NOW); midnight.setHours(0, 5, 0, 0);
	const seenAt = new Date(NOW); seenAt.setHours(0, 1, 0, 0); // same local day as both resets, so no weekday is added
	const at = (ms: number, show: any) => describeRateLimitHeaders(anthropicRateLimitHeaders({ status: "rejected", resetsAt: ms / 1000 }), seenAt.getTime(), { when: "always", format: "full", show })!.footer;
	assert.equal(at(evening.getTime(), "clock-24h"), `Claude limit reached · resets at ${hhmm(evening.getTime())}`);
	assert.match(hhmm(evening.getTime()), /17\D01/);
	assert.match(hhmm(midnight.getTime()), /00\D05/);
	assert.doesNotMatch(hhmm(evening.getTime()), /AM|PM|am|pm/);
	assert.equal(at(midnight.getTime(), "clock-24h"), `Claude limit reached · resets at ${hhmm(midnight.getTime())}`);
	assert.equal(at(evening.getTime(), "clock-12h"), `Claude limit reached · resets at ${hmm12(evening.getTime())}`);
	assert.equal(at(midnight.getTime(), "clock-12h"), `Claude limit reached · resets at ${hmm12(midnight.getTime())}`);
	assert.match(hmm12(evening.getTime()), /^5\D01\s?\S/, "5:01 followed by the day period");
	assert.match(hmm12(midnight.getTime()), /^12\D05\s?\S/, "00:05 is 12:05 in the 12-hour clock");
	assert.notEqual(hmm12(evening.getTime()), hmm12(evening.getTime() - 12 * 3600_000), "AM and PM differ");
});
const dayHhmm = (ms: number) => `${new Date(ms).toLocaleDateString([], { weekday: "short" })} ${hhmm(ms)}`;
/** What the footer shows for a reset at `ms` seen at NOW: the time alone on the same local day, with the weekday on another (the rule `clock()` follows). */
const clockAt = (ms: number) => (new Date(ms).toDateString() === new Date(NOW).toDateString() ? hhmm(ms) : dayHhmm(ms));

test("reset show clock-24h: full (resets at HH:MM) and compact ↻HH:MM; another day adds the weekday; countdown stays the default", () => {
	const soon = NOW + 52 * 60_000, later = NOW + 200_000_000;
	const i = info({ unifiedWindows: { five_hour: { utilization: 0.63, resetsAt: soon / 1000 }, seven_day: { utilization: 0.74, resetsAt: later / 1000 } } });
	const d = (format: any, show?: any) => describeRateLimitHeaders(anthropicRateLimitHeaders(i), NOW, { when: "always", format, show })!;
	assert.equal(d("full", "clock-24h").footer, `Claude 5h 63% (resets at ${clockAt(soon)}) · 7d 74% (resets at ${dayHhmm(later)})`);
	assert.equal(d("compact", "clock-24h").footer, `Claude 5h 63% ↻${clockAt(soon)} · 7d 74% ↻${dayHhmm(later)}`);
	assert.match(dayHhmm(later), /^\S+ /, "the other-day reset names its weekday");
	assert.equal(d("full", "countdown").footer, "Claude 5h 63% (resets in 52m) · 7d 74% (resets in 2d 7h)");
	assert.equal(d("compact", "countdown").footer, "Claude 5h 63% ↻52m · 7d 74% ↻2d 7h");
	assert.equal(d("full").footer, d("full", "countdown").footer, "no show means countdown");
	assert.equal(d("compact").footer, d("compact", "countdown").footer);
	assert.equal(describeRateLimitHeaders(anthropicRateLimitHeaders(i), NOW)!.footer, d("full", "countdown").footer, "the default options are countdown");
});

test("reset show clock-24h: the reached-limit footer and the warning fallback say 'resets at'; pop-up messages are unchanged; warning still colors the reset part", () => {
	const at = NOW + 7500_000;
	const clock = { when: "always", format: "full", show: "clock-24h" } as any;
	const r = describeRateLimitHeaders(anthropicRateLimitHeaders({ status: "rejected", resetsAt: at / 1000, rateLimitType: "seven_day_opus" }), NOW, clock)!;
	assert.equal(r.footer, `Claude limit reached · resets at ${clockAt(at)}`);
	assert.equal(r.message, describeRateLimitHeaders(anthropicRateLimitHeaders({ status: "rejected", resetsAt: at / 1000, rateLimitType: "seven_day_opus" }), NOW)!.message);
	assert.match(r.message!, /Resets in 2h 5m \(.+\)\./);
	for (const when of ["always", "near", "never"]) assert.equal(describeRateLimitHeaders(anthropicRateLimitHeaders({ status: "rejected", resetsAt: at / 1000 }), NOW, { ...clock, when })!.footer, `Claude limit reached · resets at ${clockAt(at)}`);
	const soon = NOW + 2400_000;
	const noWindowReset = info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.91 } }, resetsAt: soon / 1000 });
	const f = describeRateLimitHeaders(anthropicRateLimitHeaders(noWindowReset), NOW, { ...clock, when: "near" })!;
	assert.equal(f.footer, `Claude 5h 91% · resets at ${clockAt(soon)}`);
	assert.match(f.message!, /^Claude usage warning \(5-hour window\): 91% used\. Resets in 40m \(.+\)\.$/);
	const w = info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.91, resetsAt: soon / 1000 } }, resetsAt: soon / 1000 });
	assert.equal(paint(describeRateLimitHeaders(anthropicRateLimitHeaders(w), NOW, { when: "near", format: "compact", show: "clock-24h" } as any)!.segments, fake), `Claude <error>5h 91%</error> <warning>↻${clockAt(soon)}</warning>`);
});

test("the handler follows reset show on every response and on refresh", () => {
	const reset = { v: { when: "always", format: "compact", show: "countdown" } as any };
	const handle = createRateLimitHandler({ now: () => NOW, reset: () => reset.v });
	const { status, ctx } = fakeCtx();
	handle(evOf(info()), ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", "Claude 5h 14% ↻2h 5m · 7d 50% ↻2d 7h"]);
	reset.v = { when: "always", format: "compact", show: "clock-24h" };
	handle.refresh(ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", `Claude 5h 14% ↻${clockAt(NOW + 7500_000)} · 7d 50% ↻${clockAt(NOW + 200_000_000)}`]);
});

test("the handler follows the reset settings on every response and on refresh", () => {
	const reset = { v: { when: "always", format: "compact" } as any };
	const handle = createRateLimitHandler({ now: () => NOW, reset: () => reset.v });
	const { status, ctx } = fakeCtx();
	handle(evOf(info()), ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", "Claude 5h 14% ↻2h 5m · 7d 50% ↻2d 7h"]);
	reset.v = { when: "near", format: "compact" };
	handle.refresh(ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", "Claude 5h 14% · 7d 50%"]);
});

test("label relay: the footer prefix is ⎍ in every state, loop is 🔁, asterisk/star/keycap are emoji asterisks; pop-up messages still say Claude", () => {
	const d = (i: any) => describeRateLimitHeaders(anthropicRateLimitHeaders(i), NOW, { when: "always", format: "compact" }, "relay")!;
	assert.equal(d(info()).footer, "⎍ 5h 14% ↻2h 5m · 7d 50% ↻2d 7h");
	assert.equal(describeRateLimitHeaders(anthropicRateLimitHeaders(info()), NOW, { when: "always", format: "compact" }, "loop")!.footer, "🔁 5h 14% ↻2h 5m · 7d 50% ↻2d 7h");
	assert.equal(describeRateLimitHeaders(anthropicRateLimitHeaders(info()), NOW, { when: "always", format: "compact" }, "asterisk")!.footer, "✨ 5h 14% ↻2h 5m · 7d 50% ↻2d 7h");
	assert.equal(describeRateLimitHeaders(anthropicRateLimitHeaders(info()), NOW, { when: "always", format: "compact" }, "star")!.footer, "⭐ 5h 14% ↻2h 5m · 7d 50% ↻2d 7h");
	assert.equal(describeRateLimitHeaders(anthropicRateLimitHeaders(info()), NOW, { when: "always", format: "compact" }, "keycap")!.footer, "💠 5h 14% ↻2h 5m · 7d 50% ↻2d 7h");
	assert.equal(describeRateLimitHeaders({ "anthropic-ratelimit-unified-status": "allowed" }, NOW, undefined, "relay")!.footer, "⎍ ok");
	const r = d({ status: "rejected", resetsAt: NOW / 1000 + 7500 });
	assert.equal(r.footer, "⎍ limit reached · resets in 2h 5m");
	assert.match(r.message!, /^Claude usage limit reached/);
	const w = d(info({ status: "allowed_warning" }));
	assert.match(w.footer, /^⎍ 5h 14%/);
	assert.match(w.message!, /^Claude usage warning/);
	assert.equal(describeRateLimitHeaders(anthropicRateLimitHeaders(info()), NOW, { when: "always", format: "compact" })!.footer, "Claude 5h 14% ↻2h 5m · 7d 50% ↻2d 7h");
});

test("the handler follows the label setting on every response and on refresh", () => {
	const label = { v: "relay" as any };
	const handle = createRateLimitHandler({ now: () => NOW, reset: () => ({ when: "never", format: "full" }), statusLabel: () => label.v });
	const { status, ctx } = fakeCtx();
	handle(evOf(info()), ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", "⎍ 5h 14% · 7d 50%"]);
	label.v = "claude";
	handle.refresh(ctx);
	assert.deepEqual(status.at(-1), ["claude-relay", "Claude 5h 14% · 7d 50%"]);
});

test("reset when near: only the window near its own limit shows its reset time; every window when none reports a status", () => {
	const w = (u5: number, s5: string, s7: string) => info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: u5, resetsAt: NOW / 1000 + 2400, status: s5 }, seven_day: { utilization: 0.5, resetsAt: NOW / 1000 + 200_000, status: s7 } } });
	const d = (i: any, format: any = "compact") => describeRateLimitHeaders(anthropicRateLimitHeaders(i), NOW, { when: "near", format })!.footer;
	assert.equal(d(w(0.91, "allowed_warning", "allowed")), "Claude 5h 91% ↻40m · 7d 50%");
	assert.equal(d(w(0.91, "allowed", "allowed_warning"), "full"), "Claude 5h 91% · 7d 50% (resets in 2d 7h)");
	const noStatus = info({ status: "allowed_warning", unifiedWindows: { five_hour: { utilization: 0.91, resetsAt: NOW / 1000 + 2400 }, seven_day: { utilization: 0.5, resetsAt: NOW / 1000 + 200_000 } } });
	assert.equal(d(noStatus), "Claude 5h 91% ↻40m · 7d 50% ↻2d 7h");
	assert.equal(describeRateLimitHeaders(anthropicRateLimitHeaders(w(0.91, "allowed_warning", "allowed")), NOW, { when: "always", format: "compact" })!.footer, "Claude 5h 91% ↻40m · 7d 50% ↻2d 7h", "always ignores the per-window status");
});

test("repaint paints the last usage with the current clock only when usage was seen and the usage line is on; never the login line", () => {
	const clock = { now: NOW };
	const on = { v: true };
	let logins = 0;
	const handle = createRateLimitHandler({ now: () => clock.now, usageStatus: () => on.v, login: () => { logins++; } });
	const { status, ctx } = fakeCtx();
	assert.equal(handle.repaint(ctx), "no-usage");
	assert.deepEqual(status, []);
	handle(evOf(info()), ctx);
	status.length = 0;
	clock.now = NOW + 60 * 60_000;
	assert.equal(handle.repaint(ctx), "painted");
	assert.deepEqual(status, [["claude-relay", "Claude 5h 14% (resets in 1h 5m) · 7d 50% (resets in 2d 6h)"]]);
	on.v = false;
	status.length = 0;
	assert.equal(handle.repaint(ctx), "usage-off");
	assert.deepEqual(status, []);
	assert.equal(logins, 0, "repaint never repaints the login line");
});

test("repaint with usage seen only while the line was off paints it once the line is on", () => {
	const on = { v: false };
	const handle = createRateLimitHandler({ now: () => NOW, usageStatus: () => on.v });
	const { status, ctx } = fakeCtx();
	handle(evOf(info()), ctx);
	assert.equal(handle.repaint(ctx), "usage-off");
	on.v = true;
	assert.equal(handle.repaint(ctx), "painted");
	assert.equal(status.length, 1);
});

test("every label prefix draws as emoji or text without U+FE0F, so mobile terminals that ignore the variation selector show it as designed", () => {
	for (const [label, prefix] of Object.entries(LABEL_PREFIX)) assert.equal(prefix.includes("\uFE0F"), false, label);
	assert.deepEqual(LABEL_PREFIX, { claude: "Claude", relay: "⎍", loop: "🔁", asterisk: "✨", star: "⭐", keycap: "💠" });
});
