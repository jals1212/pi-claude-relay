import { test } from "node:test";
import assert from "node:assert/strict";
import { registerRelay, adoptProvider } from "../src/register.ts";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const piAi = {
	collapseSystemMessages: (c: any) => c,
	getCurrentSystemPrompt: () => "",
	getCurrentTools: () => [],
	createAssistantMessageEventStream: () => ({ push() {}, end() {} }),
};

function fakePi() {
	const registered: [string, any][] = [];
	const handlers: Record<string, Function> = {};
	const commands: Record<string, any> = {};
	const shortcuts: [string, any][] = [];
	return {
		registered, handlers, commands, shortcuts,
		pi: {
			registerProvider: (name: string, config: any) => { registered.push([name, config]); },
			on: (event: string, h: Function) => { handlers[event] = h; },
			registerCommand: (name: string, options: any) => { commands[name] = options; },
			registerShortcut: (key: string, options: any) => { shortcuts.push([key, options]); },
		} as any,
	};
}

test("registers the built-in `anthropic` provider with streamSimple and no catalog/auth replacement", () => {
	const { pi, registered } = fakePi();
	const provider = registerRelay(pi, { piAi: piAi as any, env: {} });
	assert.ok(provider);
	assert.equal(registered.length, 1);
	const [name, config] = registered[0];
	assert.equal(name, "anthropic");
	assert.equal(typeof config.streamSimple, "function");
	assert.equal(config.api, "anthropic-messages");
	for (const key of ["models", "apiKey", "baseUrl", "oauth", "headers", "authHeader", "refreshModels", "name"]) {
		assert.equal(key in config, false, `config must not set ${key}`);
	}
});

test("closes the relay session when the Pi session shuts down", async () => {
	const { pi, handlers } = fakePi();
	registerRelay(pi, { piAi: piAi as any, env: {} });
	assert.equal(typeof handlers.session_shutdown, "function");
	await handlers.session_shutdown({}, { sessionManager: { getSessionId: () => "s1" } });
});

test("PI_CLAUDE_RELAY=off|0|false registers nothing, so Pi streams Anthropic directly", () => {
	for (const v of ["off", "0", "false", "OFF"]) {
		const { pi, registered, handlers } = fakePi();
		const provider = registerRelay(pi, { piAi: piAi as any, env: { PI_CLAUDE_RELAY: v } });
		assert.equal(provider, undefined, v);
		assert.equal(registered.length, 0, v);
		assert.deepEqual(Object.keys(handlers), [], v);
	}
});

test("other PI_CLAUDE_RELAY values keep the relay on", () => {
	const { pi, registered } = fakePi();
	registerRelay(pi, { piAi: piAi as any, env: { PI_CLAUDE_RELAY: "on" } });
	assert.equal(registered.length, 1);
});

test("registers an after_provider_response handler that shows Claude quota in the footer and warns when not allowed", () => {
	const { pi, handlers } = fakePi();
	registerRelay(pi, { piAi: piAi as any, env: {} });
	assert.equal(typeof handlers.after_provider_response, "function");
	const status: any[] = [], notes: any[] = [];
	const ctx = { ui: { setStatus: (...a: any[]) => status.push(a), notify: (...a: any[]) => notes.push(a) } };
	handlers.after_provider_response({ status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Date.now() / 1000 + 3600) } }, ctx);
	assert.equal(status[0][0], "claude-relay");
	assert.match(status[0][1], /^Claude limit reached · resets in /);
	assert.equal(notes[0][1], "error");
});

function loginCtx(auth: { configured: boolean; source?: string }, oauth: boolean, provider = "anthropic") {
	const status: any[] = [];
	const model = { provider, id: "claude-sonnet-5-5" };
	const ctx = {
		model,
		ui: { setStatus: (...a: any[]) => status.push(a) },
		modelRegistry: {
			getProviderAuthStatus: (p: string) => (p === "anthropic" ? auth : { configured: false }),
			isUsingOAuth: () => oauth,
			getAll: () => [{ provider: "anthropic", id: "claude-sonnet-5-5" }],
		},
	};
	return { ctx, status };
}

test("session_start shows the relay and the space's Anthropic login in the footer right away", async () => {
	const cases: [{ configured: boolean; source?: string }, boolean, string][] = [
		[{ configured: true, source: "stored" }, true, "✓ Claude relay · subscription"],
		[{ configured: true, source: "stored" }, false, "✓ Claude relay · API key"],
		[{ configured: false }, false, "✗ Claude relay · no Anthropic login in this space (/login)"],
	];
	for (const [auth, oauth, expected] of cases) {
		const { pi, handlers } = fakePi();
		registerRelay(pi, { piAi: piAi as any, env: {} });
		const { ctx, status } = loginCtx(auth, oauth);
		await handlers.session_start({ type: "session_start" }, ctx);
		assert.deepEqual(status, [["claude-relay", expected]]);
	}
});

test("the login status works when the current model is not Anthropic, and never breaks the session", async () => {
	const { pi, handlers } = fakePi();
	registerRelay(pi, { piAi: piAi as any, env: {} });
	const { ctx, status } = loginCtx({ configured: true, source: "stored" }, true, "openai");
	await handlers.session_start({ type: "session_start" }, ctx);
	assert.deepEqual(status, [["claude-relay", "✓ Claude relay · subscription"]]);
	await handlers.session_start({ type: "session_start" }, { ui: { setStatus() { throw new Error("no ui"); } } });
});

test("opted out: no login status", () => {
	const { pi, handlers } = fakePi();
	registerRelay(pi, { piAi: piAi as any, env: { PI_CLAUDE_RELAY: "off" } });
	assert.equal(handlers.session_start, undefined);
});

// --- /claude-relay notify (S6) ---
const STATE = (w: string, l: string) => `Claude relay notifications: warning ${w}, limit ${l}`;
const USAGE = "Usage: /claude-relay stats (default) | settings | notify [warning|limit] [on|off] | timing [on|off] | status [on|off] | refresh | reset [when always|near|never] [format full|compact] [show countdown|clock-12h|clock-24h] | label [claude|relay|loop|asterisk|star|keycap] | keepalive [on|off] | hooks [test|edit]";

function tmpSettings() {
	const dir = mkdtempSync(join(tmpdir(), "relay-settings-"));
	return { dir, file: join(dir, "agent", "claude-relay-settings.json"), done: () => rmSync(dir, { recursive: true, force: true }) };
}
function setup(file: string) {
	const f = fakePi();
	registerRelay(f.pi, { piAi: piAi as any, env: {}, settingsFile: file });
	const notes: [string, string | undefined][] = [];
	const status: any[] = [];
	const ctx = { ui: { notify: (m: string, t?: string) => notes.push([m, t]), setStatus: (...a: any[]) => status.push(a) } };
	const run = (args: string) => f.commands["claude-relay"].handler(args, ctx);
	return { ...f, notes, status, ctx, run };
}
const rejected = () => ({ status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Date.now() / 1000 + 3600) } });
const warned = () => ({ status: 200, headers: { "anthropic-ratelimit-unified-status": "allowed_warning", "anthropic-ratelimit-unified-representative-claim": "five_hour", "anthropic-ratelimit-unified-reset": String(Date.now() / 1000 + 3600) } });

test("registers the claude-relay command with a description and argument completions", async () => {
	const t = tmpSettings();
	try {
		const { commands } = setup(t.file);
		const cmd = commands["claude-relay"];
		assert.equal(typeof cmd.handler, "function");
		assert.equal(typeof cmd.description, "string");
		const labels = (items: any) => (items ?? []).map((i: any) => i.value);
		assert.deepEqual(labels(await cmd.getArgumentCompletions("")), ["stats", "settings", "notify", "timing", "status", "refresh", "reset", "label", "keepalive", "hooks"]);
		assert.deepEqual(labels(await cmd.getArgumentCompletions("status ")), ["status on", "status off"]);
		assert.match(cmd.description, /status/);
		assert.match(cmd.description, /refresh/);
		assert.deepEqual(labels(await cmd.getArgumentCompletions("timing ")), ["timing on", "timing off"]);
		assert.ok(/timing/.test(cmd.description) && /notify/.test(cmd.description) && /stats/.test(cmd.description));
		assert.match(cmd.description, /keepalive/);
		assert.match(cmd.description, /reset \[when always\|near\|never\] \[format full\|compact\] \[show countdown\|clock-12h\|clock-24h\]/);
		assert.deepEqual(labels(await cmd.getArgumentCompletions("reset ")), ["reset when", "reset format", "reset show"]);
		assert.deepEqual(labels(await cmd.getArgumentCompletions("reset show ")), ["reset show countdown", "reset show clock-12h", "reset show clock-24h"]);
		assert.deepEqual(labels(await cmd.getArgumentCompletions("st")), ["stats", "status"]);
		assert.equal(await cmd.getArgumentCompletions("stats "), null);
		assert.deepEqual(labels(await cmd.getArgumentCompletions("notify ")), ["notify warning", "notify limit"]);
		assert.deepEqual(labels(await cmd.getArgumentCompletions("notify warning ")), ["notify warning on", "notify warning off"]);
		assert.equal(await cmd.getArgumentCompletions("bogus "), null);
	} finally { t.done(); }
});

test("opted out: no command", () => {
	const { pi, commands } = fakePi();
	registerRelay(pi, { piAi: piAi as any, env: { PI_CLAUDE_RELAY: "off" } });
	assert.deepEqual(Object.keys(commands), []);
});

test("/claude-relay notify shows the state (defaults on/on) as info and writes nothing", async () => {
	const t = tmpSettings();
	try {
		const { run, notes } = setup(t.file);
		await run("notify");
		assert.deepEqual(notes, [[STATE("on", "on"), "info"]]);
		assert.equal(existsSync(t.file), false);
	} finally { t.done(); }
});

test("setting warning or limit is independent, confirmed with the state line, and persisted as JSON with mode 0600", async () => {
	const t = tmpSettings();
	try {
		const { run, notes } = setup(t.file);
		await run("notify warning off");
		assert.deepEqual(notes.at(-1), [STATE("off", "on"), "info"]);
		assert.deepEqual(JSON.parse(readFileSync(t.file, "utf8")), { notify: { warning: false, limit: true } });
		assert.equal(statSync(t.file).mode & 0o777, 0o600);
		await run("notify limit off");
		assert.deepEqual(notes.at(-1), [STATE("off", "off"), "info"]);
		await run("notify warning on");
		assert.deepEqual(notes.at(-1), [STATE("on", "off"), "info"]);
		assert.deepEqual(JSON.parse(readFileSync(t.file, "utf8")), { notify: { warning: true, limit: false } });
		await run("  notify   limit   on  ");
		assert.deepEqual(notes.at(-1), [STATE("on", "on"), "info"]);
		await run("notify");
		assert.deepEqual(notes.at(-1), [STATE("on", "on"), "info"]);
	} finally { t.done(); }
});

test("invalid input warns with the usage text and leaves state and file unchanged", async () => {
	const t = tmpSettings();
	try {
		const { run, notes } = setup(t.file);
		await run("notify limit off");
		const before = readFileSync(t.file, "utf8");
		for (const bad of ["bogus", "notify bogus", "notify warning", "notify warning maybe", "notify warning on extra", "notify on", "notify limit off now"]) {
			notes.length = 0;
			await run(bad);
			assert.deepEqual(notes, [[USAGE, "warning"]], JSON.stringify(bad));
			assert.equal(readFileSync(t.file, "utf8"), before, JSON.stringify(bad));
		}
		notes.length = 0;
		await run("notify");
		assert.deepEqual(notes, [[STATE("on", "off"), "info"]]);
	} finally { t.done(); }
});

test("invalid input on a fresh space creates no settings file", async () => {
	const t = tmpSettings();
	try {
		const { run } = setup(t.file);
		await run("notify warning maybe");
		assert.equal(existsSync(t.file), false);
	} finally { t.done(); }
});

test("the switches control the pop-ups independently while the footer keeps updating", async () => {
	const t = tmpSettings();
	try {
		const { run, handlers, notes, status, ctx } = setup(t.file);
		await run("notify warning off");
		notes.length = 0;
		handlers.after_provider_response(warned(), ctx);
		assert.deepEqual(notes, []);
		assert.equal(status.length, 1);
		handlers.after_provider_response(rejected(), ctx);
		assert.equal(notes.length, 1);
		assert.equal(notes[0][1], "error");
		await run("notify warning on");
		await run("notify limit off");
		notes.length = 0;
		const before = status.length;
		handlers.after_provider_response(warned(), ctx);
		assert.equal(notes.length, 1);
		assert.equal(notes[0][1], "warning");
		handlers.after_provider_response(rejected(), ctx);
		assert.equal(notes.length, 1);
		assert.equal(status.length, before + 2);
		assert.match(status.at(-1)[1], /^Claude limit reached/);
	} finally { t.done(); }
});

test("settings survive a fresh registerRelay (reload from the file)", async () => {
	const t = tmpSettings();
	try {
		await setup(t.file).run("notify limit off");
		const second = setup(t.file);
		await second.run("notify");
		assert.deepEqual(second.notes, [[STATE("on", "off"), "info"]]);
		second.handlers.after_provider_response(rejected(), second.ctx);
		assert.equal(second.notes.length, 1);
		assert.equal(second.status.length, 1);
	} finally { t.done(); }
});

test("a corrupt, unreadable-shape or partial settings file falls back to defaults without throwing", async () => {
	const t = tmpSettings();
	try {
		setup(t.file); // ensure nothing is written on load
		const { mkdirSync } = await import("node:fs");
		mkdirSync(join(t.dir, "agent"), { recursive: true });
		const cases: [string, string][] = [
			["{not json", STATE("on", "on")],
			["null", STATE("on", "on")],
			["[]", STATE("on", "on")],
			['{"notify":"x"}', STATE("on", "on")],
			['{"notify":{"warning":"no","limit":false}}', STATE("on", "off")],
			['{"notify":{"warning":false}}', STATE("off", "on")],
		];
		for (const [content, expected] of cases) {
			writeFileSync(t.file, content);
			const { run, notes } = setup(t.file);
			await run("notify");
			assert.deepEqual(notes, [[expected, "info"]], content);
		}
		writeFileSync(t.file, "{not json");
		const { run, notes } = setup(t.file);
		await run("notify warning off");
		assert.deepEqual(JSON.parse(readFileSync(t.file, "utf8")), { notify: { warning: false, limit: true } });
		assert.deepEqual(notes.at(-1), [STATE("off", "on"), "info"]);
	} finally { t.done(); }
});

test("a settings file that cannot be written still updates the switch in memory and never throws", async () => {
	const t = tmpSettings();
	try {
		// parent "directory" is a regular file, so the write must fail
		writeFileSync(join(t.dir, "agent"), "x");
		const { run, notes } = setup(t.file);
		await run("notify warning off");
		assert.deepEqual(notes, [[STATE("off", "on"), "info"], ["Could not save the setting; it applies until Pi restarts.", "warning"]]);
	} finally { t.done(); }
});

test("login status with Pi's theme: ✓ (subscription, API key) stays uncolored, ✗ line is error; plain without a theme", async () => {
	const fake = { fg: (c: string, t: string) => `<${c}>${t}</${c}>` };
	const cases: [{ configured: boolean }, boolean, any, string][] = [
		[{ configured: true }, true, fake, "✓ Claude relay · subscription"],
		[{ configured: true }, false, fake, "✓ Claude relay · API key"],
		[{ configured: false }, false, fake, "<error>✗ Claude relay · no Anthropic login in this space (/login)</error>"],
		[{ configured: true }, true, undefined, "✓ Claude relay · subscription"],
		[{ configured: true }, true, { fg() { throw new Error("boom"); } }, "✓ Claude relay · subscription"],
	];
	for (const [auth, oauth, theme, expected] of cases) {
		const { pi, handlers } = fakePi();
		registerRelay(pi, { piAi: piAi as any, env: {} });
		const { ctx, status } = loginCtx(auth, oauth);
		(ctx.ui as any).theme = theme;
		await handlers.session_start({ type: "session_start" }, ctx);
		assert.deepEqual(status, [["claude-relay", expected]]);
	}
});

// --- lifecycle (T11 / S8) ---
const flush = () => new Promise((r) => setTimeout(r, 0));
const req = { messages: [{ role: "user", content: "x", timestamp: 1 }] } as any;
const claudeModel = { id: "claude-sonnet-5-5", api: "anthropic-messages", provider: "anthropic" } as any;

test("session_start registers the Pi session id as persistent; any other id is throwaway; shutdown closes and forgets it", async () => {
	const closed: string[] = [];
	const { pi, handlers } = fakePi();
	const provider = registerRelay(pi, {
		piAi: piAi as any, env: {},
		newSession: (key) => ({ async stream(_r, emit) { emit({ type: "done", reason: "stop", message: {} as any }); }, async close() { closed.push(key); } }),
	})!;
	await handlers.session_start({ type: "session_start" }, { sessionManager: { getSessionId: () => "main" } });
	provider.streamSimple(claudeModel, req, { sessionId: "main" } as any);
	provider.streamSimple(claudeModel, req, { sessionId: "summary-xyz" } as any);
	await flush(); await flush();
	assert.equal(provider.sessionCount(), 1, "only the registered session survives");
	assert.deepEqual(closed, ["summary-xyz"]);
	await handlers.session_shutdown({}, { sessionManager: { getSessionId: () => "main" } });
	assert.deepEqual(closed, ["summary-xyz", "main"]);
	assert.equal(provider.sessionCount(), 0);
});

test("session_start without a session manager still works (login footer only)", async () => {
	const { pi, handlers } = fakePi();
	registerRelay(pi, { piAi: piAi as any, env: {} });
	await handlers.session_start({ type: "session_start" }, {});
});

test("adoptProvider: one process exit listener across reloads; the previous provider's sessions are closed; exit closes the current one", async () => {
	const calls: string[] = [];
	const mk = (name: string) => ({ closeAll: async () => { calls.push(name); } });
	let exitCb: (() => void) | undefined;
	const listeners: string[] = [];
	const proc = { once: (ev: string, cb: () => void) => { listeners.push(ev); exitCb = cb; } } as any;
	adoptProvider(mk("p1"), proc);
	adoptProvider(mk("p2"), proc);
	adoptProvider(undefined, proc); // reloaded with the relay switched off
	adoptProvider(mk("p3"), proc);
	await flush();
	assert.deepEqual(listeners, ["exit"], "registered once");
	assert.deepEqual(calls, ["p1", "p2"], "each previous provider closed when the factory runs again");
	exitCb!();
	await flush();
	assert.deepEqual(calls, ["p1", "p2", "p3"]);
});


// --- prompt-cache stats and debug log (T14 / S9) ---
const sha8 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

function statsRig(env: NodeJS.ProcessEnv = {}, prompt = "SECRET SYSTEM PROMPT") {
	const f = fakePi();
	const infos: any[] = [];
	const byKey: Record<string, any[]> = {};
	const tools = [{ name: "read", description: "Read a file", parameters: { type: "object" } }];
	const ai = {
		collapseSystemMessages: (c: any) => c,
		getCurrentSystemPrompt: () => prompt,
		getCurrentTools: () => tools,
		createAssistantMessageEventStream: () => ({ push() {}, end() {} }),
	};
	const provider = registerRelay(f.pi, {
		piAi: ai as any, env,
		newSession: (key, onTurn) => ({ async stream(_r, emit) { emit({ type: "done", reason: "stop", message: {} as any }); onTurn((byKey[key] ?? infos).shift()); }, async close() {} }),
	})!;
	const notes: [string, string | undefined][] = [];
	const ctx = { ui: { notify: (m: string, t?: string) => notes.push([m, t]) } };
	const ask = (key: string, extra: any = {}) => provider.streamSimple(claudeModel, { messages: [{ role: "system", content: "s" }, { role: "user", content: "x", timestamp: 1 }, { role: "assistant", content: [], timestamp: 2 }] } as any, { sessionId: key, apiKey: "sk-ant-oat01-DEBUGSECRET", ...extra } as any);
	return { ...f, provider, infos, byKey, notes, ctx, ask, tools, stats: () => f.commands["claude-relay"].handler("stats", ctx) };
}
const U = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({ input, output, cacheRead, cacheWrite });

test("/claude-relay stats: exact text without restarts, as an info notification", async () => {
	const r = statsRig();
	await r.handlers.session_start({ type: "session_start" }, { sessionManager: { getSessionId: () => "main" } });
	r.infos.push({ plan: "spawn", usage: U(10, 5, 0, 90), stopReason: "stop" }, { plan: "send", usage: U(10, 5, 80, 10), stopReason: "stop" });
	r.ask("main"); r.ask("main");
	r.ask("main", { maxTokens: 1 }); // cache warm request, answered locally
	await flush(); await flush();
	await r.stats();
	assert.deepEqual(r.notes, [["Claude relay stats: 2 turns · cache hit 40%\nprocess starts: 1 · restarts: 0\ncache warm requests answered locally: 1 · one-off requests: 0\nlatency timing: off (/claude-relay timing on records it)", "info"]]);
});

test("/claude-relay stats: restarts by reason, and throwaway-session turns counted as one-off requests", async () => {
	const r = statsRig();
	await r.handlers.session_start({ type: "session_start" }, { sessionManager: { getSessionId: () => "main" } });
	r.infos.push(
		{ plan: "spawn", usage: U(1, 0, 2, 0) },
		{ plan: "restart", reason: "abort", usage: U(1, 0, 2, 0) },
		{ plan: "restart", reason: "model" },
		{ plan: "restart", reason: "abort" },
	);
	r.byKey["summary-123"] = [{ plan: "spawn", usage: U(9, 9, 9, 9) }]; // throwaway session (compaction)
	for (let i = 0; i < 4; i++) r.ask("main");
	r.ask("summary-123");
	await flush(); await flush(); await flush();
	await r.stats();
	assert.equal(r.notes[0][0], "Claude relay stats: 4 turns · cache hit 67%\nprocess starts: 1 · restarts: 3 (abort 2, model 1)\ncache warm requests answered locally: 0 · one-off requests: 1\nlatency timing: off (/claude-relay timing on records it)");
	assert.equal(r.notes[0][1], "info");
});

test("/claude-relay stats with nothing recorded, with extra arguments, and with notify untouched", async () => {
	const r = statsRig();
	await r.stats();
	assert.equal(r.notes[0][0], "Claude relay stats: 0 turns · cache hit 0%\nprocess starts: 0 · restarts: 0\ncache warm requests answered locally: 0 · one-off requests: 0\nlatency timing: off (/claude-relay timing on records it)");
	await r.commands["claude-relay"].handler("stats now", r.ctx);
	assert.deepEqual(r.notes[1], [USAGE, "warning"]);
	await r.commands["claude-relay"].handler("notify", r.ctx);
	assert.equal(r.notes[2][0], STATE("on", "on"));
});

test("two providers keep separate stats", async () => {
	const a = statsRig(), b = statsRig();
	await a.handlers.session_start({}, { sessionManager: { getSessionId: () => "main" } });
	a.infos.push({ plan: "spawn" });
	a.ask("main");
	await flush(); await flush();
	await b.stats();
	assert.match(b.notes[0][0], /^Claude relay stats: 0 turns/);
});

test("PI_CLAUDE_RELAY_DEBUG_LOG: one JSON line per settled turn, mode 0600, hashes only, no prompt text, credential or session key", async () => {
	const dir = mkdtempSync(join(tmpdir(), "relay-debug-"));
	const file = join(dir, "debug.log");
	try {
		const r = statsRig({ PI_CLAUDE_RELAY_DEBUG_LOG: file });
		await r.handlers.session_start({ type: "session_start" }, { sessionManager: { getSessionId: () => "main" } });
		r.infos.push({ plan: "spawn", usage: U(10, 5, 0, 90), stopReason: "stop" }, { plan: "restart", reason: "abort", usage: U(1, 2, 3, 4), stopReason: "toolUse" }, { plan: "restart", reason: "system-prompt", changed: ["system-prompt", "tools"], usage: U(1, 2, 3, 4), stopReason: "toolUse" }, { plan: "send", usage: U(1, 2, 3, 4), stopReason: "error", skippedCalls: 3, error: { message: "Claude called a tool Pi did not offer: bash", trail: ["message_start", "message_stop"] } });
		const before = Date.now();
		r.ask("main"); r.ask("main"); r.ask("main"); r.ask("main");
		await flush(); await flush(); await flush(); await flush();
		const text = readFileSync(file, "utf8");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		const lines = text.trimEnd().split("\n").map((l) => JSON.parse(l));
		assert.equal(lines.length, 4);
		const toolsHash = sha8(JSON.stringify(r.tools.map((t) => [t.name, t.description, t.parameters])));
		for (const l of lines) {
			assert.equal(typeof l.t, "number");
			assert.ok(l.t >= before && l.t <= Date.now());
			delete l.t;
		}
		assert.deepEqual(Object.keys(lines[0]), ["session", "plan", "stopReason", "usage", "systemPromptHash", "toolsHash", "messages"]);
		assert.deepEqual(lines[0], { session: sha8("main"), plan: "spawn", stopReason: "stop", usage: U(10, 5, 0, 90), systemPromptHash: sha8("SECRET SYSTEM PROMPT"), toolsHash, messages: 2 });
		assert.deepEqual(lines[1], { session: sha8("main"), plan: "restart", reason: "abort", stopReason: "toolUse", usage: U(1, 2, 3, 4), systemPromptHash: sha8("SECRET SYSTEM PROMPT"), toolsHash, messages: 2 });
		assert.deepEqual(lines[2], { session: sha8("main"), plan: "restart", reason: "system-prompt", changed: ["system-prompt", "tools"], stopReason: "toolUse", usage: U(1, 2, 3, 4), systemPromptHash: sha8("SECRET SYSTEM PROMPT"), toolsHash, messages: 2 });
		assert.deepEqual(lines[3], { session: sha8("main"), plan: "send", stopReason: "error", usage: U(1, 2, 3, 4), skippedCalls: 3, error: { message: "Claude called a tool Pi did not offer: bash", trail: ["message_start", "message_stop"] }, systemPromptHash: sha8("SECRET SYSTEM PROMPT"), toolsHash, messages: 2 });
		for (const secret of ["sk-ant-oat01-DEBUGSECRET", "SECRET SYSTEM PROMPT", "\"main\"", "Read a file", "http://127.0.0.1"]) assert.equal(text.includes(secret), false, secret);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("debug log: off without the env var, and a write failure is swallowed (the turn and the stats still work)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "relay-debug-"));
	try {
		const off = statsRig({});
		await off.handlers.session_start({}, { sessionManager: { getSessionId: () => "main" } });
		off.infos.push({ plan: "spawn" }); off.ask("main");
		await flush(); await flush();
		assert.deepEqual(readdirSync(dir), []);

		const bad = statsRig({ PI_CLAUDE_RELAY_DEBUG_LOG: join(dir, "missing-dir", "x.log") });
		await bad.handlers.session_start({}, { sessionManager: { getSessionId: () => "main" } });
		bad.infos.push({ plan: "spawn" }); bad.ask("main");
		await flush(); await flush();
		await bad.stats();
		assert.match(bad.notes[0][0], /^Claude relay stats: 1 turns/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the exit hook closes sessions synchronously (transcripts are removed before the process ends)", () => {
	let exit: (() => void) | undefined;
	const proc = { once: (_e: string, h: () => void) => { exit = h; } } as any;
	const calls: string[] = [];
	adoptProvider({ closeAll: async () => { calls.push("async"); }, closeAllNow: () => { calls.push("now"); } }, proc);
	exit!();
	assert.deepEqual(calls, ["now"]);
});

// --- /claude-relay timing and the settings menu ---
function timingRig(env: NodeJS.ProcessEnv = {}) {
	const t = tmpSettings();
	const timingFile = join(t.dir, "agent", "claude-relay-timing.jsonl");
	const f = fakePi();
	const infos: any[] = [];
	const tools = [{ name: "read", description: "Read a file", parameters: { type: "object" } }];
	const ai = { ...piAi, getCurrentSystemPrompt: () => "SECRET SYSTEM PROMPT", getCurrentTools: () => tools };
	const provider = registerRelay(f.pi, {
		piAi: ai as any, env, settingsFile: t.file, timingFile,
		newSession: (_key, onTurn) => ({ async stream(_r, emit) { emit({ type: "done", reason: "stop", message: {} as any }); onTurn(infos.shift()); }, async close() {} }),
	})!;
	const notes: [string, string | undefined][] = [];
	const ctx = { ui: { notify: (m: string, ty?: string) => notes.push([m, ty]) } };
	const run = (args: string) => f.commands["claude-relay"].handler(args, ctx);
	const ask = () => provider.streamSimple(claudeModel, { messages: [{ role: "system", content: "s" }, { role: "user", content: "TOP SECRET USER TEXT", timestamp: 1 }, { role: "assistant", content: [], timestamp: 2 }] } as any, { sessionId: "main", apiKey: "sk-ant-oat01-X" } as any);
	const info = () => ({ plan: "send", resumed: false, usage: U(1, 9, 0, 0), stopReason: "stop", timing: { model: "claude-sonnet-5-5", firstLine: 40, messageStart: 50, firstText: 70, stop: 90, settle: 91 } });
	return { ...f, t, timingFile, infos, notes, ctx, run, ask, info, provider };
}

test("/claude-relay timing: off by default; on persists with the log path; off persists; the file is only read from the settings", async () => {
	const r = timingRig();
	try {
		await r.run("timing");
		assert.deepEqual(r.notes.at(-1), ["Claude relay timing: off", "info"]);
		assert.equal(existsSync(r.t.file), false);
		await r.run("timing on");
		assert.deepEqual(r.notes.at(-1), [`Claude relay timing: on (${r.timingFile})`, "info"]);
		assert.deepEqual(JSON.parse(readFileSync(r.t.file, "utf8")), { timing: true });
		assert.equal(statSync(r.t.file).mode & 0o777, 0o600);
		await r.run("  TIMING   status".replace("status", ""));
		assert.deepEqual(r.notes.at(-1), [`Claude relay timing: on (${r.timingFile})`, "info"]);
		await r.run("timing off");
		assert.deepEqual(r.notes.at(-1), ["Claude relay timing: off", "info"]);
		assert.deepEqual(JSON.parse(readFileSync(r.t.file, "utf8")), { timing: false });
	} finally { r.t.done(); }
});

test("/claude-relay timing with an invalid argument shows the usage and leaves the file alone; notify keeps working next to timing", async () => {
	const r = timingRig();
	try {
		await r.run("timing maybe");
		await r.run("timing on now");
		await r.run("timing on off");
		assert.deepEqual(r.notes, [[USAGE, "warning"], [USAGE, "warning"], [USAGE, "warning"]]);
		assert.equal(existsSync(r.t.file), false);
		await r.run("timing on");
		await r.run("notify limit off");
		assert.equal(r.notes.at(-1)![0], STATE("on", "off"));
		assert.deepEqual(JSON.parse(readFileSync(r.t.file, "utf8")), { timing: true, notify: { warning: true, limit: false } });
	} finally { r.t.done(); }
});

test("timing on: a settled turn appends one content-free JSON line asynchronously and /claude-relay stats shows its summary; off writes nothing", async () => {
	const r = timingRig();
	try {
		await r.handlers.session_start({ type: "session_start" }, { sessionManager: { getSessionId: () => "main" } });
		r.infos.push(r.info());
		r.ask(); await flush(); await flush();
		assert.equal(existsSync(r.timingFile), false, "off by default: nothing written");
		await r.run("timing on");
		r.infos.push(r.info());
		r.ask(); await flush(); await flush();
		// The line is appended asynchronously: wait until it is complete (the file can exist, still empty, for a moment).
		const complete = () => existsSync(r.timingFile) && readFileSync(r.timingFile, "utf8").endsWith("\n");
		for (let i = 0; i < 100 && !complete(); i++) await new Promise((res) => setTimeout(res, 10));
		const text = readFileSync(r.timingFile, "utf8");
		const lines = text.trim().split("\n");
		assert.equal(lines.length, 1);
		const rec = JSON.parse(lines[0]);
		assert.equal(rec.output, 9); assert.equal(rec.firstText, 70); assert.equal(rec.model, "claude-sonnet-5-5");
		for (const secret of ["TOP SECRET", "SECRET SYSTEM", "sk-ant", "read"]) assert.equal(text.includes(secret), false, secret);
		assert.equal(statSync(r.timingFile).mode & 0o777, 0o600);
		await r.run("timing");
		assert.deepEqual(r.notes.at(-1), [`Claude relay timing: on (${r.timingFile})`, "info"], "timing shows only the switch");
		await r.run("stats");
		assert.match(r.notes.at(-1)![0], new RegExp(`^Claude relay stats: 2 turns · cache hit \\d+%\\n.*\\n.*\\nlatency, last 1 request · median / p90\\nfirst event: 40 / 40 ms \\(n=1\\)\\nfirst text or tool call: 70 / 70 ms \\(n=1\\)\\ntotal: 91 / 91 ms \\(n=1\\)\\noutput rate: 450 tok/s median, 450 slowest 10% \\(n=1\\)$`));
		await r.run("timing off");
		r.infos.push(r.info());
		r.ask(); await flush(); await flush(); await new Promise((res) => setTimeout(res, 30));
		assert.equal(readFileSync(r.timingFile, "utf8"), text, "off again: no new line");
	} finally { r.t.done(); }
});

/** A relay with a fake pi-tui menu: counts how often the menu opens and records every notification. */
function menuRig(file: string) {
	const f = fakePi();
	const menu = { opened: 0, items: [] as any[], last: undefined as any };
	const lib = {
		SettingsList: class { onChange: any; constructor(i: any[], _m: number, _t: any, onChange: any) { this.onChange = onChange; menu.items = i; menu.opened++; menu.last = this; } render() { return []; } invalidate() {} handleInput() {} },
		getSettingsListTheme: () => ({}), truncateToWidth: (s: string) => s,
	};
	registerRelay(f.pi, { piAi: piAi as any, env: {}, settingsFile: file, loadTuiLib: async () => lib as any });
	const notes: any[] = [];
	const ui = { notify: (m: string, ty?: string) => notes.push([m, ty]), custom: async (factory: any) => { factory({ requestRender() {} }, {}, {}, () => {}); } };
	return { menu, notes, ui, handler: f.commands["claude-relay"].handler, tui: { ui, hasUI: true, mode: "tui" } };
}

const EMPTY_STATS = "Claude relay stats: 0 turns · cache hit 0%\nprocess starts: 0 · restarts: 0\ncache warm requests answered locally: 0 · one-off requests: 0\nlatency timing: off (/claude-relay timing on records it)";

test("/claude-relay without arguments shows the full stats in every mode and never opens the menu or writes settings", async () => {
	const t = tmpSettings();
	try {
		const r = menuRig(t.file);
		await r.handler("", r.tui);
		await r.handler("   ", r.tui);
		await r.handler("stats", r.tui);
		await r.handler("", { ui: { notify: r.ui.notify }, hasUI: false, mode: "print" });
		await r.handler("", { ui: r.ui, hasUI: true, mode: "rpc" });
		await r.handler("", undefined);
		assert.equal(r.menu.opened, 0);
		assert.deepEqual(r.notes, Array(5).fill([EMPTY_STATS, "info"]), "one stats notification per call that has a UI");
		assert.equal(existsSync(t.file), false);
	} finally { t.done(); }
});

test("/claude-relay settings opens the menu in the TUI, shows the usage text without one; text subcommands never open it", async () => {
	const t = tmpSettings();
	try {
		const r = menuRig(t.file);
		await r.handler("settings", r.tui);
		assert.equal(r.menu.opened, 1);
		assert.deepEqual(r.notes, []);
		assert.ok(r.menu.items.length >= 3);
		r.menu.last.onChange("timing", "on");
		assert.deepEqual(JSON.parse(readFileSync(t.file, "utf8")), { timing: true });
		await r.handler("  Settings ", r.tui);
		assert.equal(r.menu.opened, 2);

		for (const args of ["notify", "stats", "timing"]) await r.handler(args, r.tui);
		assert.equal(r.menu.opened, 2, "text subcommands stay text");
		assert.equal(r.notes.length, 3);

		r.notes.length = 0;
		await r.handler("settings", { ui: r.ui, hasUI: true, mode: "rpc" });
		await r.handler("settings", { ui: { notify: r.ui.notify }, hasUI: false, mode: "print" });
		await r.handler("settings", undefined);
		assert.equal(r.menu.opened, 2);
		assert.deepEqual(r.notes, [[USAGE, "warning"], [USAGE, "warning"]]);
	} finally { t.done(); }
});

// --- usage in the status bar ---
const USAGE_STATE = (on: string) => `Claude relay usage in status bar: ${on}`;
const LOGIN_LINE = "✓ Claude relay · subscription";
function statusSetup(file: string, extra: Record<string, unknown> = {}) {
	const f = fakePi();
	registerRelay(f.pi, { piAi: piAi as any, env: {}, settingsFile: file, ...extra });
	const { ctx: base, status } = loginCtx({ configured: true }, true);
	const notes: [string, string | undefined][] = [];
	const ctx = { ...base, ui: { ...base.ui, notify: (m: string, t?: string) => notes.push([m, t]) } };
	const run = (args: string) => f.commands["claude-relay"].handler(args, ctx);
	return { ...f, ctx, status, notes, run };
}
const allowed = () => ({ status: 200, headers: { "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-5h-utilization": "0.48", "anthropic-ratelimit-unified-7d-utilization": "0.73" } });
const USAGE_LINE = "Claude 5h 48% · 7d 73%";

test("/claude-relay status shows the state (default on) and writes nothing", async () => {
	const t = tmpSettings();
	try {
		const { run, notes, status } = statusSetup(t.file);
		await run("status");
		assert.deepEqual(notes, [[USAGE_STATE("on"), "info"]]);
		assert.deepEqual(status, []);
		assert.equal(existsSync(t.file), false);
	} finally { t.done(); }
});

test("status off restores the login line at once and keeps usage out of the footer; pop-ups still fire; on shows the last usage at once", async () => {
	const t = tmpSettings();
	try {
		const { run, notes, status, handlers, ctx } = statusSetup(t.file);
		handlers.after_provider_response(allowed(), ctx);
		assert.deepEqual(status.at(-1), ["claude-relay", USAGE_LINE]);
		await run("status off");
		assert.deepEqual(notes.at(-1), [USAGE_STATE("off"), "info"]);
		assert.deepEqual(status.at(-1), ["claude-relay", LOGIN_LINE]);
		assert.deepEqual(JSON.parse(readFileSync(t.file, "utf8")), { status: { usage: false } });
		const n = status.length;
		handlers.after_provider_response(allowed(), ctx);
		handlers.after_provider_response(rejected(), ctx);
		assert.equal(status.length, n, "no usage footer while off");
		assert.equal(notes.filter((x) => x[1] === "error").length, 1, "the limit pop-up still fires");
		await run("status");
		assert.deepEqual(notes.at(-1), [USAGE_STATE("off"), "info"]);
		await run("status on");
		assert.deepEqual(notes.at(-1), [USAGE_STATE("on"), "info"]);
		assert.match(status.at(-1)[1], /^Claude limit reached/, "the last usage seen (while off) is shown at once");
		handlers.after_provider_response(allowed(), ctx);
		assert.deepEqual(status.at(-1), ["claude-relay", USAGE_LINE]);
	} finally { t.done(); }
});

test("reset show clock-24h repaints the footer at once with clock times; countdown brings the countdown back; the choice survives a fresh registerRelay", async () => {
	const t = tmpSettings();
	try {
		const { run, notes, status, handlers, ctx } = statusSetup(t.file);
		handlers.after_provider_response(rejected(), ctx);
		assert.match(status.at(-1)[1], /^Claude limit reached · resets in /);
		await run("reset show clock-24h");
		assert.deepEqual(notes.at(-1), ["Claude relay reset time in status bar: always, full, clock-24h", "info"]);
		assert.match(status.at(-1)[1], /^Claude limit reached · resets at (?:\p{L}+\.? )?\d/u);
		assert.deepEqual(JSON.parse(readFileSync(t.file, "utf8")), { status: { resetShow: "clock-24h" } });
		const b = statusSetup(t.file);
		b.handlers.after_provider_response(rejected(), b.ctx);
		assert.match(b.status.at(-1)[1], /^Claude limit reached · resets at (?:\p{L}+\.? )?\d/u);
		await run("reset show countdown");
		assert.match(status.at(-1)[1], /^Claude limit reached · resets in /);
	} finally { t.done(); }
});

test("status on with no usage seen yet shows the login line; the setting survives a fresh registerRelay", async () => {
	const t = tmpSettings();
	try {
		const a = statusSetup(t.file);
		await a.run("status off");
		await a.run("status on");
		assert.deepEqual(a.status.at(-1), ["claude-relay", LOGIN_LINE]);
		await a.run("status off");
		const b = statusSetup(t.file);
		await b.run("status");
		assert.deepEqual(b.notes, [[USAGE_STATE("off"), "info"]]);
		b.handlers.after_provider_response(allowed(), b.ctx);
		assert.deepEqual(b.status, []);
	} finally { t.done(); }
});

test("status off with no login line to restore clears the usage from the footer instead of leaving it", async () => {
	for (const registry of [undefined, { getProviderAuthStatus: () => { throw new Error("boom"); } }]) {
		const t = tmpSettings();
		try {
			const s = statusSetup(t.file);
			const ctx = { ...s.ctx, modelRegistry: registry };
			s.handlers.after_provider_response(allowed(), ctx);
			assert.deepEqual(s.status.at(-1), ["claude-relay", USAGE_LINE]);
			await s.commands["claude-relay"].handler("status off", ctx);
			assert.deepEqual(s.status.at(-1), ["claude-relay", undefined], "no usage left in the footer");
		} finally { t.done(); }
	}
});

test("status with invalid arguments warns with the usage text and changes nothing; a failed save still applies and warns", async () => {
	const t = tmpSettings();
	try {
		const { run, notes, status } = statusSetup(t.file);
		for (const bad of ["status maybe", "status on extra", "status off now", "status usage on"]) {
			notes.length = 0;
			await run(bad);
			assert.deepEqual(notes, [[USAGE, "warning"]], bad);
		}
		assert.equal(existsSync(t.file), false);
		assert.deepEqual(status, []);
		const f2 = tmpSettings();
		try {
			writeFileSync(join(f2.dir, "agent"), "x"); // the write must fail
			const s = statusSetup(f2.file);
			await s.run("status off");
			assert.deepEqual(s.notes, [[USAGE_STATE("off"), "info"], ["Could not save the setting; it applies until Pi restarts.", "warning"]]);
			assert.deepEqual(s.status.at(-1), ["claude-relay", LOGIN_LINE], "the footer still follows the in-memory value");
		} finally { f2.done(); }
	} finally { t.done(); }
});

test("the /claude-relay menu toggle updates the live footer without a restart", async () => {
	const t = tmpSettings();
	try {
		let list: any;
		class L { items: any[]; onChange: any; constructor(items: any[], _m: number, _t: unknown, onChange: any) { this.items = items; this.onChange = onChange; list = this; } render() { return []; } invalidate() {} }
		const s = statusSetup(t.file, { loadTuiLib: async () => ({ SettingsList: L as any, getSettingsListTheme: () => ({}), truncateToWidth: (x: string) => x }) });
		const ctx = { ...s.ctx, mode: "tui", hasUI: true, ui: { ...s.ctx.ui, custom: async (factory: any) => { factory({ requestRender() {} }, undefined, {}, () => {}); } } };
		await s.commands["claude-relay"].handler("settings", ctx);
		assert.equal(list.items.find((i: any) => i.id === "status.usage").currentValue, "on");
		s.handlers.after_provider_response(allowed(), ctx);
		assert.deepEqual(s.status.at(-1), ["claude-relay", USAGE_LINE]);
		list.onChange("status.usage", "off");
		assert.deepEqual(s.status.at(-1), ["claude-relay", LOGIN_LINE]);
		assert.deepEqual(JSON.parse(readFileSync(t.file, "utf8")), { status: { usage: false } });
		list.onChange("status.usage", "on");
		assert.deepEqual(s.status.at(-1), ["claude-relay", USAGE_LINE]);
	} finally { t.done(); }
});


// --- cache keepalive wiring ---
test("sessions get the keepalive setting and a report sink that feeds /claude-relay stats; the stats line appears only after a ping", async () => {
	const dir = mkdtempSync(join(tmpdir(), "relay-settings-"));
	try {
		const f = fakePi();
		let ka: any;
		const provider = registerRelay(f.pi, { piAi: piAi as any, env: {}, settingsFile: join(dir, "s.json"), configDir: join(dir, "cfg"), newSession: (_key, _onTurn, keepalive) => { ka = keepalive; return { async stream() {}, async close() {}, closeNow() {} } as any; } })!;
		const notes: [string, string | undefined][] = [];
		const ctx = { ui: { notify: (m: string, t?: string) => notes.push([m, t]) } };
		const command = (args: string) => f.commands["claude-relay"].handler(args, ctx);
		provider.streamSimple(claudeModel, { messages: [{ role: "user", content: "x", timestamp: 1 }] } as any, { sessionId: "main" } as any);
		await flush();
		assert.deepEqual(ka.keepaliveSettings(), { enabled: false, intervalMinutes: 55, maxIdleMinutes: 180 });
		await command("keepalive on");
		assert.deepEqual(notes.pop(), ["Claude relay cache keepalive: on (a ping every 55 min of idle time, up to 180 min)", "info"]);
		assert.equal(ka.keepaliveSettings().enabled, true, "the session reads the live setting");
		await command("stats");
		assert.doesNotMatch(notes.pop()![0], /keepalive/);
		ka.onKeepalive({ status: "ok", input: 3, output: 2, cacheRead: 50000, cacheWrite: 120 });
		ka.onKeepalive({ status: "skipped", reason: "quota", input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		await command("stats");
		const [text, type] = notes.pop()!;
		assert.equal(type, "info");
		assert.equal(text.split("\n")[0], "Claude relay stats: 0 turns · cache hit 0%");
		assert.equal(text.split("\n")[3], "cache keepalive pings: 1 sent · 1 skipped · 0 failed · read 50000 · written 120 tokens");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("keepalive ping reports reach the same stats object /claude-relay stats shows", async () => {
	const f = fakePi();
	let sink: any;
	const ai: any = { collapseSystemMessages: (c: any) => c, getCurrentSystemPrompt: () => "p", getCurrentTools: () => [], createAssistantMessageEventStream: () => ({ push() {}, end() {} }) };
	const dir = mkdtempSync(join(tmpdir(), "relay-ka-"));
	try {
		const provider = registerRelay(f.pi, { piAi: ai, env: {}, settingsFile: join(dir, "s.json"), newSession: (_k: string, _t: any, ka: any) => { sink = ka.onKeepalive; return { async stream() {}, async close() {}, closeNow() {} } as any; } } as any)!;
		provider.streamSimple(claudeModel, { messages: [{ role: "user", content: "x", timestamp: 1 }] } as any, { sessionId: "k", apiKey: "sk-ant-oat01-X" } as any);
		await new Promise((r) => setTimeout(r, 50));
		sink({ status: "ok", input: 3, output: 2, cacheRead: 90, cacheWrite: 4 });
		assert.equal(provider.stats.summary().pings.sent, 1);
		const notes: string[] = [];
		await f.commands["claude-relay"].handler("stats", { ui: { notify: (m: string) => notes.push(m) } });
		assert.match(notes.join("\n"), /cache keepalive pings: 1 sent · 0 skipped · 0 failed · read 90 · written 4 tokens/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

function hooksSetup(settings: unknown) {
	const dir = mkdtempSync(join(tmpdir(), "relay-hooks-"));
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify(settings));
	const f = fakePi();
	const sent: any[] = [], emitted: any[] = [];
	f.pi.sendUserMessage = (...a: any[]) => { sent.push(a); };
	f.pi.events = { emit: (...a: any[]) => emitted.push(a), on() {} };
	registerRelay(f.pi, { piAi: piAi as any, env: {}, settingsFile: file });
	const notes: any[] = [], status: any[] = [];
	const ctx = { ui: { notify: (...a: any[]) => notes.push(a), setStatus: (...a: any[]) => status.push(a) } };
	return { ...f, file, sent, emitted, notes, status, ctx, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const limit5h = (resetSec: number) => ({ status: 429, headers: {
	"anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetSec), "anthropic-ratelimit-unified-representative-claim": "five_hour",
	"anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": String(resetSec), "anthropic-ratelimit-unified-5h-utilization": "1",
} });

test("quotaLimit hooks: the Pi command runs as a command when the run settles, the footer and pop-up still show, pi.events gets the event", () => {
	const s = hooksSetup({ hooks: { quotaLimit: [{ window: "5h", run: "/mox {resetIn} continúa" }] } });
	try {
		const reset = Math.floor(Date.now() / 1000) + 2 * 3600 + 30;
		s.handlers.after_provider_response(limit5h(reset), s.ctx);
		assert.deepEqual(s.sent, [], "nothing is sent while the run is streaming");
		assert.match(s.status.at(-1)[1], /^Claude limit reached/);
		assert.equal(s.notes.length, 1);
		assert.equal(typeof s.handlers.agent_settled, "function");
		s.handlers.agent_settled({ aborted: false }, s.ctx);
		assert.deepEqual(s.sent, [["/mox +2h1m continúa", { expandPromptTemplates: true }]]);
		assert.equal(s.emitted.length, 1);
		assert.equal(s.emitted[0][0], "claude-relay:quota");
		assert.equal(s.emitted[0][1].resetsAt, reset);
		s.handlers.after_provider_response(limit5h(reset), s.ctx);
		s.handlers.agent_settled({ aborted: false }, s.ctx);
		assert.equal(s.sent.length, 1, "once per reset");
	} finally { s.done(); }
});

test("quotaLimit hooks: none configured sends nothing; /claude-relay hooks lists and dry-runs them", async () => {
	const none = hooksSetup({});
	try {
		none.handlers.after_provider_response(limit5h(Math.floor(Date.now() / 1000) + 3600), none.ctx);
		none.handlers.agent_settled({}, none.ctx);
		assert.deepEqual(none.sent, []);
	} finally { none.done(); }
	const s = hooksSetup({ hooks: { quotaLimit: [{ window: "5h", run: "/mox {resetIn} continúa" }] } });
	try {
		await s.commands["claude-relay"].handler("hooks", s.ctx);
		await s.commands["claude-relay"].handler("hooks test", s.ctx);
		assert.deepEqual(s.notes, [["Claude relay hooks:\nquotaLimit (5h): /mox {resetIn} continúa", "info"], ["Claude relay hooks test (dry run, nothing is run):\nquotaLimit (5h): /mox +5h continúa", "info"]]);
		assert.deepEqual(s.sent, []);
		assert.match(s.commands["claude-relay"].description, /hooks \[test\|edit\]/);
	} finally { s.done(); }
});

test("hooks edit: the editor flow opens from the command, saves to the settings file and applies at once (no restart); other keys are kept", async () => {
	const s = hooksSetup({ timing: true });
	try {
		const picks = [/^quotaLimit/, /^\+ Add hook/, /^5h/];
		const ctx = { ...s.ctx, ui: { ...s.ctx.ui,
			select: async (_t: string, options: string[]) => { const re = picks.shift()!; const hit = options.find((o) => re.test(o)); assert.ok(hit, String(re)); return hit; },
			editor: async (_t: string, prefill?: string) => { assert.equal(prefill, "/mox {resetIn} "); return "/mox {resetIn} sigue"; },
		} };
		await s.commands["claude-relay"].handler("hooks edit", ctx);
		assert.deepEqual(JSON.parse(readFileSync(s.file, "utf8")), { timing: true, hooks: { quotaLimit: [{ window: "5h", run: "/mox {resetIn} sigue" }] } });
		assert.equal(s.notes.length, 1);
		assert.match(s.notes[0][0], /^Claude relay hook saved\. Dry run \(nothing is run\): quotaLimit \(5h\): \/mox \+5h sigue$/);
		// the hook just added runs on the next limit, without a restart
		const reset = Math.floor(Date.now() / 1000) + 2 * 3600 + 30;
		s.handlers.after_provider_response(limit5h(reset), s.ctx);
		s.handlers.agent_settled({ aborted: false }, s.ctx);
		assert.deepEqual(s.sent, [["/mox +2h1m sigue", { expandPromptTemplates: true }]]);
		assert.deepEqual(picks, [], "every select was asked");
	} finally { s.done(); }
});

test("hooks edit without dialogs (text mode) warns how to edit the file by hand; hooks, hooks test and unknown subcommands behave as before", async () => {
	const s = hooksSetup({ hooks: { quotaLimit: [{ window: "5h", run: "/mox {resetIn} continúa" }] } });
	try {
		await s.commands["claude-relay"].handler("hooks edit", s.ctx);
		await s.commands["claude-relay"].handler("  HOOKS   Edit ", s.ctx);
		assert.equal(s.notes.length, 2);
		for (const [m, t] of s.notes.splice(0)) { assert.equal(t, "warning"); assert.ok(m.includes("hooks.quotaLimit") && m.includes("s.json"), m); }
		await s.commands["claude-relay"].handler("hooks", s.ctx);
		await s.commands["claude-relay"].handler("hooks test", s.ctx);
		await s.commands["claude-relay"].handler("hooks run", s.ctx);
		await s.commands["claude-relay"].handler("hooks edit now", s.ctx);
		assert.deepEqual(s.notes, [
			["Claude relay hooks:\nquotaLimit (5h): /mox {resetIn} continúa", "info"],
			["Claude relay hooks test (dry run, nothing is run):\nquotaLimit (5h): /mox +5h continúa", "info"],
			[USAGE, "warning"], [USAGE, "warning"],
		]);
		const labels = async (p: string) => ((await s.commands["claude-relay"].getArgumentCompletions(p)) ?? []).map((i: any) => i.value);
		assert.deepEqual(await labels("hooks "), ["hooks test", "hooks edit"]);
		assert.deepEqual(s.sent, []);
	} finally { s.done(); }
});

// --- footer refresh: 60 s timer and /claude-relay refresh ---
const RNOW = 1_800_000_000_000;
const usageAt = () => ({ status: 200, headers: {
	"anthropic-ratelimit-unified-status": "allowed",
	"anthropic-ratelimit-unified-5h-utilization": "0.48", "anthropic-ratelimit-unified-5h-reset": String(RNOW / 1000 + 3600),
	"anthropic-ratelimit-unified-7d-utilization": "0.73",
} });
const FRESH_LINE = (rel: string) => `Claude 5h 48% (resets in ${rel}) · 7d 73%`;

function fakeTimers() {
	const timers: { fn: () => void; ms: number; unrefd: boolean; cleared: boolean; unref(): void }[] = [];
	return {
		timers,
		live: () => timers.filter((t) => !t.cleared),
		api: {
			setInterval: (fn: () => void, ms: number) => { const t = { fn, ms, unrefd: false, cleared: false, unref() { t.unrefd = true; } }; timers.push(t); return t; },
			clearInterval: (t: any) => { t.cleared = true; },
		},
	};
}
function refreshSetup(file: string, extra: Record<string, unknown> = {}) {
	const clock = { now: RNOW };
	const ft = fakeTimers();
	const s = statusSetup(file, { now: () => clock.now, timers: ft.api, ...extra });
	return { ...s, clock, ft };
}
const tick = (ft: ReturnType<typeof fakeTimers>) => { for (const t of ft.live()) t.fn(); };

test("session_start starts one 60 s unref'd timer that repaints the usage line with the current clock", async () => {
	const t = tmpSettings();
	try {
		const { handlers, ctx, status, clock, ft } = refreshSetup(t.file);
		assert.equal(ft.timers.length, 0, "no timer before the session starts");
		await handlers.session_start({ type: "session_start" }, ctx);
		assert.equal(ft.live().length, 1);
		assert.equal(ft.live()[0].ms, 60_000);
		assert.equal(ft.live()[0].unrefd, true);
		handlers.after_provider_response(usageAt(), ctx);
		assert.deepEqual(status.at(-1), ["claude-relay", FRESH_LINE("1h")]);
		clock.now = RNOW + 30 * 60_000;
		tick(ft);
		assert.deepEqual(status.at(-1), ["claude-relay", FRESH_LINE("30m")]);
		await handlers.session_start({ type: "session_start" }, ctx);
		assert.equal(ft.live().length, 1, "a second session_start never leaves two timers");
	} finally { t.done(); }
});

test("the timer never paints the login line: nothing before usage was seen, nothing while the usage line is off", async () => {
	const t = tmpSettings();
	try {
		const { handlers, ctx, status, run, ft } = refreshSetup(t.file);
		await handlers.session_start({ type: "session_start" }, ctx);
		const afterStart = status.length;
		assert.equal(afterStart, 1, "only the login line session_start shows");
		tick(ft);
		assert.equal(status.length, afterStart, "no usage seen: the tick paints nothing");
		handlers.after_provider_response(usageAt(), ctx);
		await run("status off");
		const n = status.length;
		tick(ft);
		assert.equal(status.length, n, "usage line off: the tick paints nothing");
		await run("status on");
		const m = status.length;
		tick(ft);
		assert.equal(status.length, m + 1);
		assert.match(status.at(-1)[1], /^Claude 5h 48%/);
	} finally { t.done(); }
});

test("the timer repaints on the latest ctx seen and a stale ctx never throws out of the tick", async () => {
	const t = tmpSettings();
	try {
		const { handlers, ctx, status, ft } = refreshSetup(t.file);
		await handlers.session_start({ type: "session_start" }, ctx);
		const later: any[] = [];
		const ctx2 = { ui: { setStatus: (...a: any[]) => later.push(a) } };
		handlers.after_provider_response(usageAt(), ctx2);
		const n = status.length;
		tick(ft);
		assert.equal(later.length, 2);
		assert.equal(status.length, n, "the earlier ctx is not painted any more");
		let dead = false;
		const stale = { get ui(): any { if (dead) throw new Error("This extension ctx is stale after session replacement or reload."); return { setStatus() {} }; } };
		await handlers.session_start({ type: "session_start" }, stale);
		handlers.after_provider_response(usageAt(), stale);
		dead = true;
		assert.doesNotThrow(() => tick(ft));
	} finally { t.done(); }
});

test("session_shutdown clears the timer; a new factory run clears the previous run's timer; opted out registers none", async () => {
	const t = tmpSettings();
	try {
		const a = refreshSetup(t.file);
		await a.handlers.session_start({ type: "session_start" }, a.ctx);
		assert.equal(a.ft.live().length, 1);
		await a.handlers.session_shutdown({}, { sessionManager: { getSessionId: () => "s1" } });
		assert.equal(a.ft.live().length, 0, "cleared at shutdown");

		const b = refreshSetup(t.file);
		await b.handlers.session_start({ type: "session_start" }, b.ctx);
		assert.equal(b.ft.live().length, 1);
		const c = refreshSetup(t.file); // /reload or /new: the factory runs again
		assert.equal(b.ft.live().length, 0, "the previous factory run's timer is cleared");
		await c.handlers.session_start({ type: "session_start" }, c.ctx);
		assert.equal(c.ft.live().length, 1);

		const ft = fakeTimers();
		const off = fakePi();
		registerRelay(off.pi, { piAi: piAi as any, env: { PI_CLAUDE_RELAY: "off" }, settingsFile: t.file, timers: ft.api } as any);
		assert.equal(c.ft.live().length, 0, "even a run that registers nothing clears the previous timer");
		assert.equal(ft.timers.length, 0);
	} finally { t.done(); }
});

test("/claude-relay refresh repaints now with the current clock; with no usage seen it says so; while off it says so; extra words warn", async () => {
	const t = tmpSettings();
	try {
		const { run, notes, status, handlers, ctx, clock } = refreshSetup(t.file);
		await run("refresh");
		assert.deepEqual(notes.splice(0), [["Claude relay: no usage seen yet; it shows after the first response.", "info"]]);
		assert.deepEqual(status, []);
		handlers.after_provider_response(usageAt(), ctx);
		clock.now = RNOW + 45 * 60_000;
		await run("refresh");
		assert.deepEqual(status.at(-1), ["claude-relay", FRESH_LINE("15m")]);
		assert.deepEqual(notes.splice(0), [["Claude relay: footer refreshed.", "info"]]);
		await run("status off");
		notes.length = 0;
		const n = status.length;
		await run("refresh");
		assert.deepEqual(notes.splice(0), [["Claude relay: usage in the status bar is off; turn it on with /claude-relay status on.", "info"]]);
		assert.equal(status.length, n);
		await run("refresh now");
		assert.deepEqual(notes.splice(0), [[USAGE, "warning"]]);
	} finally { t.done(); }
});

// --- shortcuts (shortcuts.refresh / shortcuts.stats) ---
function shortcutSetup(settings: unknown, extra: Record<string, unknown> = {}) {
	const t = tmpSettings();
	mkdirSync(join(t.dir, "agent"), { recursive: true });
	if (settings !== undefined) writeFileSync(t.file, JSON.stringify(settings));
	const clock = { now: RNOW };
	const s = statusSetup(t.file, { now: () => clock.now, ...extra });
	const byKey = (key: string) => s.shortcuts.find(([k]) => k === key)?.[1];
	return { ...s, t, clock, byKey };
}

test("no shortcut is registered by default", () => {
	const r = shortcutSetup(undefined);
	try { assert.deepEqual(r.shortcuts, []); } finally { r.t.done(); }
});

test("each assigned shortcut is registered at load with a description and a handler; invalid stored keys are skipped", () => {
	const r = shortcutSetup({ shortcuts: { refresh: "ctrl+r", stats: "f6" } });
	try {
		assert.deepEqual(r.shortcuts.map(([k]) => k), ["ctrl+r", "f6"]);
		for (const [, o] of r.shortcuts) { assert.equal(typeof o.description, "string"); assert.equal(typeof o.handler, "function"); }
		assert.match(r.byKey("ctrl+r").description, /refresh/i);
		assert.match(r.byKey("f6").description, /stats/i);
	} finally { r.t.done(); }
	const bad = shortcutSetup({ shortcuts: { refresh: "r", stats: "shift+x" } });
	try { assert.deepEqual(bad.shortcuts, []); } finally { bad.t.done(); }
	const one = shortcutSetup({ shortcuts: { refresh: "r", stats: "ALT+S" } });
	try { assert.deepEqual(one.shortcuts.map(([k]) => k), ["alt+s"]); } finally { one.t.done(); }
});

test("both actions on one key (hand-edited file): registered once, for refresh", () => {
	const r = shortcutSetup({ shortcuts: { refresh: "ctrl+r", stats: "CTRL+R" } });
	try {
		assert.deepEqual(r.shortcuts.map(([k]) => k), ["ctrl+r"]);
		assert.match(r.byKey("ctrl+r").description, /refresh/i);
	} finally { r.t.done(); }
});

test("a Pi without registerShortcut, or one whose registerShortcut throws, never breaks loading", () => {
	const t = tmpSettings();
	try {
		mkdirSync(join(t.dir, "agent"), { recursive: true });
		writeFileSync(t.file, JSON.stringify({ shortcuts: { refresh: "ctrl+r", stats: "f6" } }));
		const f = fakePi();
		delete f.pi.registerShortcut;
		assert.ok(registerRelay(f.pi, { piAi: piAi as any, env: {}, settingsFile: t.file }));
		const g = fakePi();
		let calls = 0;
		g.pi.registerShortcut = () => { calls++; throw new Error("conflict"); };
		assert.ok(registerRelay(g.pi, { piAi: piAi as any, env: {}, settingsFile: t.file }));
		assert.equal(calls, 2, "a throw on the first key does not stop the second");
	} finally { t.done(); }
});

test("opted out registers no shortcut", () => {
	const t = tmpSettings();
	try {
		mkdirSync(join(t.dir, "agent"), { recursive: true });
		writeFileSync(t.file, JSON.stringify({ shortcuts: { refresh: "ctrl+r" } }));
		const f = fakePi();
		registerRelay(f.pi, { piAi: piAi as any, env: { PI_CLAUDE_RELAY: "off" }, settingsFile: t.file });
		assert.deepEqual(f.shortcuts, []);
	} finally { t.done(); }
});

test("the refresh shortcut repaints the usage line with the current clock and says nothing", async () => {
	const r = shortcutSetup({ shortcuts: { refresh: "ctrl+r" } });
	try {
		r.handlers.after_provider_response(usageAt(), r.ctx);
		r.clock.now = RNOW + 45 * 60_000;
		await r.byKey("ctrl+r").handler(r.ctx);
		assert.deepEqual(r.status.at(-1), ["claude-relay", FRESH_LINE("15m")]);
		assert.deepEqual(r.notes, []);
	} finally { r.t.done(); }
});

test("the refresh shortcut tells when there is no usage yet or the usage line is off (same wording as /claude-relay refresh) and paints nothing", async () => {
	const r = shortcutSetup({ shortcuts: { refresh: "ctrl+r" } });
	try {
		await r.byKey("ctrl+r").handler(r.ctx);
		assert.deepEqual(r.notes.splice(0), [["Claude relay: no usage seen yet; it shows after the first response.", "info"]]);
		assert.deepEqual(r.status, []);
		r.handlers.after_provider_response(usageAt(), r.ctx);
		await r.run("status off");
		r.notes.length = 0;
		const n = r.status.length;
		await r.byKey("ctrl+r").handler(r.ctx);
		assert.deepEqual(r.notes.splice(0), [["Claude relay: usage in the status bar is off; turn it on with /claude-relay status on.", "info"]]);
		assert.equal(r.status.length, n);
	} finally { r.t.done(); }
});

test("the stats shortcut notifies exactly what /claude-relay stats shows, as info, and leaves status.usage and the footer alone", async () => {
	const r = shortcutSetup({ shortcuts: { stats: "f6" }, other: 1 });
	try {
		r.handlers.after_provider_response(usageAt(), r.ctx);
		const painted = r.status.length;
		const before = readFileSync(r.t.file, "utf8");
		await r.run("stats");
		const expected = r.notes.splice(0);
		assert.equal(expected.length, 1);
		assert.match(expected[0][0], /^Claude relay stats: 0 turns · cache hit 0%\nprocess starts: 0/);
		await r.byKey("f6").handler(r.ctx);
		assert.deepEqual(r.notes.splice(0), expected, "same text and type as the command");
		assert.equal(readFileSync(r.t.file, "utf8"), before, "nothing is written");
		assert.equal(JSON.parse(readFileSync(r.t.file, "utf8")).status, undefined, "status.usage is not touched");
		assert.equal(r.status.length, painted, "the footer is not repainted");
		assert.match(r.status.at(-1)[1], /^Claude 5h 48%/);
	} finally { r.t.done(); }
});

test("the stats shortcut includes the latency part when timing is on, like the command", async () => {
	const r = shortcutSetup({ shortcuts: { stats: "f6" } });
	try {
		await r.run("timing on");
		r.notes.splice(0);
		await r.run("stats");
		const expected = r.notes.splice(0);
		assert.match(expected[0][0], /latency/);
		assert.doesNotMatch(expected[0][0], /latency timing: off/);
		await r.byKey("f6").handler(r.ctx);
		assert.deepEqual(r.notes.splice(0), expected);
	} finally { r.t.done(); }
});

test("there is no usage-toggle shortcut: only the refresh and stats actions are registered", async () => {
	const r = shortcutSetup({ shortcuts: { refresh: "ctrl+r", stats: "f6", status: "f7" } });
	try {
		assert.deepEqual(r.shortcuts.map(([k]) => k), ["ctrl+r", "f6"], "a stale shortcuts.status key is ignored");
		assert.equal(r.byKey("f6").description, "Show Claude relay stats");
	} finally { r.t.done(); }
});

test("the shortcut handlers never throw, whatever the ctx (stale, no UI, missing)", async () => {
	const r = shortcutSetup({ shortcuts: { refresh: "ctrl+r", stats: "f6" } });
	try {
		r.handlers.after_provider_response(usageAt(), r.ctx);
		const stale = { get ui(): any { throw new Error("This extension ctx is stale after session replacement or reload."); } };
		for (const ctx of [stale, {}, undefined, { ui: { notify() { throw new Error("ui"); }, setStatus() { throw new Error("ui"); } } }]) {
			await assert.doesNotReject(async () => r.byKey("ctrl+r").handler(ctx));
			await assert.doesNotReject(async () => r.byKey("f6").handler(ctx));
		}
	} finally { r.t.done(); }
});

test("a menu change of a shortcut takes effect at the next load (/reload), not before", async () => {
	const r = shortcutSetup(undefined);
	try {
		assert.deepEqual(r.shortcuts, []);
		let items: any[] = [];
		const lib = { SettingsList: class { constructor(i: any[]) { items = i; } render() { return []; } invalidate() {} handleInput() {} }, getSettingsListTheme: () => ({}), truncateToWidth: (s: string) => s, parseKey: (d: string) => d, isKeyRelease: () => false };
		const f = fakePi();
		registerRelay(f.pi, { piAi: piAi as any, env: {}, settingsFile: r.t.file, loadTuiLib: async () => lib as any });
		const ui = { notify: () => {}, custom: async (factory: any) => { factory({ requestRender() {} }, {}, {}, () => {}); } };
		await f.commands["claude-relay"].handler("settings", { ui, hasUI: true, mode: "tui" });
		items.find((i) => i.id === "shortcuts.refresh").submenu("none", () => {}).handleInput("alt+r");
		assert.deepEqual(f.shortcuts, [], "this load is unchanged");
		const g = fakePi();
		registerRelay(g.pi, { piAi: piAi as any, env: {}, settingsFile: r.t.file });
		assert.deepEqual(g.shortcuts.map(([k]) => k), ["alt+r"]);
	} finally { r.t.done(); }
});
