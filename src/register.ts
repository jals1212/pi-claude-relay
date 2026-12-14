// Wiring between Pi's extension API and the relay provider. Free of runtime Pi imports
// (pi-ai functions are injected) so the registration contract is unit-testable.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createStats } from "./stats.ts";
import { createRelayProvider, type PiAiFns, type TurnReport } from "./provider.ts";
import { createSession, type RelaySession, type SessionDeps, type TurnInfo } from "./session.ts";
import { createMcpHost } from "./mcp-host.ts";
import { spawnClaude, removeSessionTranscripts, sweepStaleTranscripts, sweepStaleLaunchDirs } from "./claude-process.ts";
import { createHooks } from "./hooks.ts";
import { editHooks } from "./hooks-editor.ts";
import { createRateLimitHandler, STATUS_ID } from "./rate-limit.ts";
import { paint, themeOf, type Segment } from "./footer-color.ts";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { COMMAND_USAGE, createSettings, refreshMessage, relayArgumentCompletions, runRelayCommand, SHORTCUT_ACTIONS, usageStatusStateLine, type ShortcutAction } from "./settings.ts";
import { createTiming } from "./timing.ts";
import { openRelayMenu, type TuiLib } from "./menu.ts";
import { API, PROVIDER, providerConfig, relayEnabled } from "./config.ts";

export interface RegisterDeps {
	piAi: PiAiFns;
	env?: NodeJS.ProcessEnv;
	cwd?: () => string;
	/** Where claude keeps its state for this Pi space; defaults to `<agent home>/claude-relay`. */
	configDir?: string;
	/** Per-space relay settings file; defaults to `<agent home>/claude-relay-settings.json`. */
	settingsFile?: string;
	/** Latency timing log; defaults to `<agent home>/claude-relay-timing.jsonl`. */
	timingFile?: string;
	/** Test seam: the clock of the footer's reset times; defaults to `Date.now`. */
	now?: () => number;
	/** Test seam: replaces the timer of the footer refresh (every {@link FOOTER_REFRESH_MS}); the handle may have `unref`. */
	timers?: { setInterval(fn: () => void, ms: number): { unref?(): unknown } | unknown; clearInterval(handle: any): void };
	/** Test seam: replaces the pi-tui loader of the `/claude-relay` menu. */
	loadTuiLib?: () => Promise<TuiLib>;
	/** Test seam: replaces the claude-backed session factory. `keepalive` is what a session needs to keep its prompt cache warm (the settings getter and the ping report sink). */
	newSession?: (key: string, onTurn: (info: TurnInfo) => void, keepalive: SessionKeepalive) => RelaySession;
}

/** What a session needs to keep its prompt cache warm: the keepalive settings getter and the sink for its ping reports. */
type SessionKeepalive = Required<Pick<SessionDeps, "keepaliveSettings" | "onKeepalive">>;

/** `PI_CLAUDE_RELAY_DEBUG_LOG=<file>`: one JSON line per settled turn, hashes and counts only (never prompt text, tool arguments, credentials or the MCP URL); a failed turn adds its error message and the shapes of claude's last events. */
function debugLogWriter(env: NodeJS.ProcessEnv) {
	return (r: TurnReport) => {
		const file = env.PI_CLAUDE_RELAY_DEBUG_LOG;
		if (!file) return;
		try {
			const { plan, reason, changed, stopReason, usage, skippedCalls, error } = r.info;
			const line = { t: Date.now(), session: createHash("sha256").update(r.sessionKey).digest("hex").slice(0, 8), plan, reason, changed, stopReason, usage, skippedCalls, error, systemPromptHash: r.systemPromptHash, toolsHash: r.toolsHash, messages: r.messages };
			appendFileSync(file, JSON.stringify(line) + "\n", { mode: 0o600 });
		} catch { /* a debug log must never break a turn */ }
	};
}

/** Removes the transcripts now and once more shortly after: a claude process killed a moment ago may still flush its transcript while it exits. */
function removeTranscriptsLater(configDir: string, ids: string[]) {
	removeSessionTranscripts(configDir, ids);
	setTimeout(() => removeSessionTranscripts(configDir, ids), 2000).unref?.();
}

/** The provider of the most recent factory run; Pi runs the extension factory again on every /reload and /new. */
type Closable = { closeAll(): Promise<void>; closeAllNow?(): void };
let current: Closable | undefined;
/** Transcripts untouched for this long belong to a Pi that crashed or was killed: removed when the relay starts. */
const STALE_TRANSCRIPT_MS = 7 * 24 * 60 * 60 * 1000;
const exitHooked = new WeakSet<object>();
/** How often the footer's usage line is repainted so its reset countdowns stay current without a turn. */
export const FOOTER_REFRESH_MS = 60_000;
/** Stops the footer timer of the most recent factory run; a new run (/reload, /new) stops its predecessor's. */
let stopFooterTimer: (() => void) | undefined;

/** Closes the previous factory run's sessions and makes `provider` the one closed at process exit; the exit listener is registered once per process. */
export function adoptProvider(provider: Closable | undefined, proc: Pick<NodeJS.Process, "once"> = process) {
	const previous = current;
	current = provider;
	if (previous && previous !== provider) void previous.closeAll().catch(() => {});
	if (!exitHooked.has(proc)) {
		exitHooked.add(proc);
		// Only synchronous work runs in an exit handler: kill claude and remove the transcripts now.
		proc.once("exit", () => { if (current?.closeAllNow) current.closeAllNow(); else void current?.closeAll(); });
	}
}

/** Registers the relay over Pi's `anthropic` provider; returns undefined (registers nothing) when opted out. */
export function registerRelay(pi: Pick<ExtensionAPI, "registerProvider" | "on" | "registerCommand"> & Partial<Pick<ExtensionAPI, "registerShortcut">>, deps: RegisterDeps) {
	stopFooterTimer?.();
	stopFooterTimer = undefined;
	if (!relayEnabled(deps.env ?? process.env)) return undefined;
	const env = deps.env ?? process.env;
	const agentHome = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	const configDir = deps.configDir ?? join(agentHome, "claude-relay");
	const settingsFile = deps.settingsFile ?? join(agentHome, "claude-relay-settings.json");
	const settings = createSettings(settingsFile);
	sweepStaleTranscripts(configDir, STALE_TRANSCRIPT_MS);
	sweepStaleLaunchDirs(configDir, STALE_TRANSCRIPT_MS);
	const timing = createTiming({ file: deps.timingFile ?? join(agentHome, "claude-relay-timing.jsonl"), enabled: () => settings.timing() });
	const writeDebugLog = debugLogWriter(env);
	// The stats exist before the provider so the pings of a session (which are not turns) can be counted into them.
	const stats = createStats();
	const keepalive: SessionKeepalive = { keepaliveSettings: () => settings.keepalive(), onKeepalive: (report) => stats.recordPing(report) };
	const createClaudeSession = (_key: string, onTurn: (info: TurnInfo) => void, sessionKeepalive: SessionKeepalive) => createSession({
		spawn: (o) => spawnClaude(o, undefined, configDir), removeTranscripts: (ids) => removeTranscriptsLater(configDir, ids), createHost: (tools) => createMcpHost({ tools }),
		api: API, provider: PROVIDER, onTurn, timing: () => settings.timing(), ...sessionKeepalive,
	});
	const newSession = deps.newSession ?? createClaudeSession;
	const provider = createRelayProvider({
		piAi: deps.piAi,
		cwd: deps.cwd ?? (() => process.cwd()),
		stats,
		newSession: (key, onTurn) => newSession(key, onTurn, keepalive),
		onTurn: (report) => { writeDebugLog(report); timing.record(report); },
	});
	pi.registerProvider(PROVIDER, providerConfig(provider.streamSimple) as any);
	// The login line (session start) and the usage line share one status id: the handler restores the login line when the usage switch goes off.
	let lastLogin: Segment[] | undefined;
	const showLogin = (ctx: any) => { lastLogin = showLoginStatus(ctx, lastLogin); };
	const rateLimit = createRateLimitHandler({ now: deps.now, notifications: () => settings.notify(), usageStatus: () => settings.usageStatus(), reset: () => ({ when: settings.resetWhen(), format: settings.resetFormat(), show: settings.resetShow() }), statusLabel: () => settings.statusLabel(), login: showLogin });
	// Hooks (`hooks.quotaLimit`): an exhausted quota is remembered from the response headers and its Pi commands run once Pi is idle.
	const hooks = createHooks({
		hooks: () => settings.hooks(),
		send: (text) => (pi as any).sendUserMessage(text, { expandPromptTemplates: true }),
		emit: (name, data) => (pi as any).events?.emit?.(name, data),
	});
	// The footer timer repaints the usage line (never the login line) on the latest ctx seen; a stale ctx must never throw out of it.
	const timers = deps.timers ?? { setInterval: (fn: () => void, ms: number) => setInterval(fn, ms), clearInterval: (h: any) => clearInterval(h) };
	let latestCtx: any;
	let footerTimer: unknown;
	const stopTimer = () => {
		if (footerTimer === undefined) return;
		try { timers.clearInterval(footerTimer); } catch { /* ignore */ }
		footerTimer = undefined;
	};
	const startTimer = () => {
		stopTimer();
		footerTimer = timers.setInterval(() => { try { rateLimit.repaint(latestCtx); } catch { /* a stale ctx or UI problem never breaks Pi */ } }, FOOTER_REFRESH_MS);
		try { (footerTimer as any)?.unref?.(); } catch { /* ignore */ }
		stopFooterTimer = stopTimer;
	};
	pi.on("after_provider_response", ((event: any, ctx: any) => {
		latestCtx = ctx;
		rateLimit(event, ctx);
		try { hooks.observe(event?.headers); } catch { /* hooks must never break a turn */ }
	}) as any);
	pi.on("agent_settled" as any, ((_event: any, ctx: any) => { try { hooks.settled(ctx); } catch { /* ignore */ } }) as any);
	pi.registerCommand("claude-relay", {
		description: "Claude relay stats (no arguments: prompt cache and latency), settings menu, the latency timing switch, usage in the status bar and the cache keepalive switch: /claude-relay [stats | settings | notify [warning|limit] [on|off] | timing [on|off] | status [on|off] | refresh | reset [when always|near|never] [format full|compact] [show countdown|clock] | label [claude|relay|loop|asterisk|star|keycap] | keepalive [on|off] | hooks [test|edit]]",
		getArgumentCompletions: relayArgumentCompletions,
		handler: async (args, ctx) => {
			const run = (text: string) => runRelayCommand(text, settings, ctx?.ui as any, provider.stats, timing, () => rateLimit.refresh(ctx as any), hooks, () => rateLimit.repaint(ctx as any));
			const word = args.trim().toLowerCase();
			const editHooksNow = () => editHooks(ctx as any, { settings, preview: (h) => hooks.preview(h), file: settingsFile });
			// No arguments: the stats, exactly as `/claude-relay stats`.
			if (word === "") return run("stats");
			if (word === "settings") {
				// The settings menu in an interactive Pi; anywhere else, or when it cannot open, the usage text.
				const opened = await openRelayMenu(ctx as any, { settings, stats: provider.stats, timing, loadLib: deps.loadTuiLib, editHooks: editHooksNow, onUsageStatus: () => rateLimit.refresh(ctx as any) });
				if (!opened) { try { (ctx as any)?.ui?.notify?.(COMMAND_USAGE, "warning"); } catch { /* UI problems never break a command */ } }
				return;
			}
			// The hooks editor: Pi's dialogs in an interactive Pi; anywhere else a warning on editing the file by hand.
			if (word.split(/\s+/).join(" ") === "hooks edit") return editHooksNow();
			run(args);
		},
	});
	// Keyboard shortcuts (`shortcuts.refresh` / `shortcuts.status`, unassigned by default): registered once at load, so a change made in the menu applies after /reload.
	// A handler never throws into Pi: a stale ctx or a UI problem is swallowed.
	const say = (ctx: any, message: string, type: "info" | "warning") => { try { ctx?.ui?.notify?.(message, type); } catch { /* ignore */ } };
	const shortcutHandlers: Record<ShortcutAction, { description: string; handler: (ctx: any) => void }> = {
		refresh: {
			description: "Claude relay refresh: repaint the usage line in the footer now",
			handler: (ctx) => {
				try {
					const result = rateLimit.repaint(ctx);
					if (result !== "painted") say(ctx, refreshMessage(result), "info");
				} catch { /* a stale ctx or UI problem never breaks Pi */ }
			},
		},
		status: {
			description: "Claude relay status: switch the usage in the status bar on or off",
			handler: (ctx) => {
				try {
					const saved = settings.setUsageStatus(!settings.usageStatus());
					try { rateLimit.refresh(ctx); } catch { /* the footer must never break Pi */ }
					say(ctx, usageStatusStateLine(settings.usageStatus()), "info");
					if (!saved) say(ctx, "Could not save the setting; it applies until Pi restarts.", "warning");
				} catch { /* never breaks Pi */ }
			},
		},
	};
	const taken = new Set<string>();
	const assigned = settings.shortcuts();
	for (const action of SHORTCUT_ACTIONS) {
		const key = assigned[action];
		// Both actions on one key (a hand-edited file): the first one keeps it.
		if (!key || taken.has(key) || typeof pi.registerShortcut !== "function") continue;
		taken.add(key);
		try { pi.registerShortcut(key as any, shortcutHandlers[action]); } catch { /* a key Pi refuses never stops the relay from loading */ }
	}
	pi.on("session_start", (_event, ctx) => {
		// Only Pi's own session ids keep a claude process alive; compaction and summaries use throwaway ids.
		try { const id = ctx?.sessionManager?.getSessionId?.(); if (id) provider.keepSession(id); } catch { /* ignore */ }
		latestCtx = ctx;
		showLogin(ctx);
		startTimer();
	});
	pi.on("session_shutdown", async (_event, ctx) => {
		stopTimer();
		latestCtx = undefined;
		await provider.closeSession(ctx.sessionManager.getSessionId());
	});
	return provider;
}

/** Footer text for the Pi space's Anthropic login, the credential the relay hands to claude. */
export function loginStatusSegments(configured: boolean, oauth: boolean): Segment[] {
	if (!configured) return [{ text: "✗ Claude relay · no Anthropic login in this space (/login)", color: "error" }];
	return [{ text: `✓ Claude relay · ${oauth ? "subscription" : "API key"}` }];
}

/** Plain-text form of the login footer. */
export function loginStatusText(configured: boolean, oauth: boolean): string {
	return loginStatusSegments(configured, oauth).map((s) => s.text).join("");
}

/**
 * Shows the relay and the space's login at session start, before the first response brings usage figures (and again when the usage footer is switched off).
 * Reads auth status only, never the credential. Returns the line shown; when the status cannot be read it shows `previous` (the last line shown), if any,
 * and with neither it clears the status, so a usage line the user switched off never stays in the footer.
 */
function showLoginStatus(ctx: any, previous?: Segment[]): Segment[] | undefined {
	if (!ctx?.ui?.setStatus) return previous;
	let segments = previous;
	try {
		const registry = ctx.modelRegistry;
		if (registry) {
			const configured = !!registry.getProviderAuthStatus?.(PROVIDER)?.configured;
			const model = ctx.model?.provider === PROVIDER ? ctx.model : (registry.getAll?.() ?? []).find((m: any) => m.provider === PROVIDER);
			const oauth = configured && !!model && !!registry.isUsingOAuth?.(model);
			segments = loginStatusSegments(configured, oauth);
		}
	} catch { /* unreadable auth status: fall back to the last line shown */ segments = previous; }
	try { ctx.ui.setStatus(STATUS_ID, segments ? paint(segments, themeOf(ctx)) : undefined); } catch { /* the footer must never break a session */ }
	return segments;
}
