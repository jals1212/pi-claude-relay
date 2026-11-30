// Cache keepalive: while a Pi session is idle, ping a throwaway fork of its live claude session before Anthropic's 1 h prompt
// cache expires, so the next real turn still reads the cached prefix. The fork is a separate claude process with the session's
// exact launch arguments plus `--resume <id> --fork-session`; it never goes through the session's own line handler, so a ping can
// never change the session's snapshot, session id or stats of real turns.
import { createTurnMapper } from "./turn.ts";
import type { McpHost, PiTool } from "./mcp-host.ts";
import type { ClaudeCredential, ClaudeProc, SpawnOptions } from "./session.ts";
import type { KeepaliveSettings } from "./settings.ts";

/**
 * Why a ping was skipped or failed.
 * skipped: `quota` (the last rate-limit info says rejected).
 * failed: `start` (host or process did not start), `write` (the ping line could not be sent), `timeout`, `exit` (the fork died),
 * `error` (claude reported an error), `tool` (the fork started a Pi tool call), `empty` (a result without any message), `interrupted` (disarmed during the ping).
 */
export type PingReason = "quota" | "start" | "write" | "timeout" | "exit" | "error" | "tool" | "empty" | "interrupted";

/** What one ping did. Tokens are what the fork reported (0 for a skipped ping). `reason` names why a ping was skipped or failed. */
export interface PingReport {
	status: "ok" | "skipped" | "failed";
	reason?: PingReason;
	input: number; output: number; cacheRead: number; cacheWrite: number;
}

/** The launch inputs of the last real request: what a fork needs to read the same cached prefix. */
export interface KeepaliveLaunch { credential: ClaudeCredential; model: string; systemPrompt: string; tools: PiTool[]; effort: string; cwd: string }
/** The session's state at the moment a ping is due; undefined when the session cannot be pinged any more (process gone, busy). */
export interface KeepaliveTarget { sessionId: string; launch: KeepaliveLaunch }

export interface KeepaliveDeps {
	/** Read when the session goes idle and whenever a ping is due; undefined or `enabled: false` means no pings. */
	settings: () => KeepaliveSettings | undefined;
	spawn: (opts: SpawnOptions) => ClaudeProc;
	createHost: (tools: PiTool[]) => McpHost;
	setTimer: (callback: () => void, ms: number) => () => void;
	now: () => number;
	removeTranscripts?: (sessionIds: string[]) => void;
	/** Called once per ping (ok, skipped or failed). */
	onKeepalive?: (report: PingReport) => void;
	api: string; provider: string; toolPrefix: string;
	isSessionId: (id: unknown) => id is string;
}

export interface Keepalive {
	/** The session went idle after a real turn that stopped: start the idle clock and schedule the first ping (when enabled).
	 * `getTarget` is asked each time a ping is due and returns the session's state then (undefined: no ping). */
	arm(getTarget: () => KeepaliveTarget | undefined): void;
	/** Cancels the idle timer and kills a ping in flight (`hard` at process exit). Never waits. */
	disarm(hard?: boolean): void;
	/** claude's `rate_limit_info`; a `rejected` status with a reset time still ahead pauses the pings. */
	noteRateLimit(info: any): void;
}

/** The single user line a ping sends. */
export const PING_PROMPT = "Reply with exactly: ok";
/** A ping that has no `result` after this long is killed. */
export const PING_TIMEOUT_MS = 60_000;
const MINUTE_MS = 60_000;
/** Anthropic's prompt cache entry (claude writes the 1 h kind): a ping due after this long without a cache touch finds it cold. */
export const CACHE_TTL_MS = 60 * MINUTE_MS;

/** The ping in flight: the only thing the idle state needs from it is to be able to abort it. */
interface ActivePing { abort(hard: boolean): void }

export function createKeepalive(deps: KeepaliveDeps): Keepalive {
	let cancelTimer: (() => void) | undefined;
	let getTarget: (() => KeepaliveTarget | undefined) | undefined;
	let idleSince = 0;
	/** When the cache was last touched: the real turn that went idle, or the last ping that completed. */
	let warmSince = 0;
	let quota: { status?: string; resetsAtMs?: number } | undefined;
	let activePing: ActivePing | undefined;
	/** Bumped by `disarm`: a timer or ping callback of an older idle period does nothing. */
	let epoch = 0;

	const settings = () => { try { return deps.settings(); } catch { return undefined; } };
	const report = (r: PingReport) => { try { deps.onKeepalive?.(r); } catch { /* an observer must not break the session */ } };
	/** The usage of a ping that did not run. */
	const noUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	function schedule() {
		const s = settings();
		if (!s?.enabled) return;
		const mine = epoch;
		cancelTimer = deps.setTimer(() => { if (mine === epoch) onDue(); }, s.intervalMinutes * MINUTE_MS);
	}

	function onDue() {
		cancelTimer = undefined;
		const s = settings();
		const target = getTarget?.();
		if (!s?.enabled || !target) return;
		if (deps.now() - idleSince >= s.maxIdleMinutes * MINUTE_MS) return; // idle for too long: no more pings until the next real turn
		if (deps.now() - warmSince >= CACHE_TTL_MS) return; // late timer (sleep): the cache is cold, a ping would only rewrite it; stop silently until the next real turn
		if (quota?.status === "rejected" && (quota.resetsAtMs === undefined || quota.resetsAtMs > deps.now())) {
			report({ status: "skipped", reason: "quota", ...noUsage });
			schedule();
			return;
		}
		void ping(target);
	}

	async function ping(target: KeepaliveTarget) {
		const mine = epoch;
		const { launch } = target;
		let finished = false;
		let host: McpHost | undefined;
		let proc: ClaudeProc | undefined;
		let forkId: string | undefined;
		let cancelTimeout = () => {};
		// `finish` uses `mapper` and `handle`, and the mapper's `emit` calls `finish`. All three are declared before anything can call
		// `finish` (the timeout, the process callbacks and `handle.abort` are installed below), so the order here is safe but must stay.
		function finish(status: "ok" | "failed", reason?: PingReason, hard = false) {
			if (finished) return;
			finished = true;
			cancelTimeout();
			if (activePing === handle) activePing = undefined;
			try { proc?.kill(hard); } catch { /* already gone */ }
			if (host) { try { host.failAll("Cache keepalive ping finished"); } catch { /* ignore */ } void Promise.resolve(host.close()).catch(() => {}); }
			if (forkId && forkId !== target.sessionId) { try { deps.removeTranscripts?.([forkId]); } catch { /* best effort */ } }
			const u = mapper.message.usage;
			if (status === "ok" && mine === epoch) warmSince = deps.now();
			report({ status, ...(reason ? { reason } : {}), input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite });
			if (mine === epoch) schedule();
		}
		const mapper = createTurnMapper({
			api: deps.api, provider: deps.provider, model: launch.model, toolPrefix: deps.toolPrefix, toolNames: launch.tools.map((x) => x.name),
			// The fork must never run a Pi tool: the first call it starts ends the ping.
			emit: (e) => { if (e.type === "toolcall_start") finish("failed", "tool"); },
		});
		const handle: ActivePing = { abort: (hard) => finish("failed", "interrupted", hard) };
		activePing = handle;
		cancelTimeout = deps.setTimer(() => finish("failed", "timeout"), PING_TIMEOUT_MS);

		try { host = deps.createHost(launch.tools); } catch { finish("failed", "start"); return; }
		try { await host.start(); } catch { finish("failed", "start"); return; }
		// Finished while start() was pending: `finish` closed a host that was still starting, so close it again now that it is up.
		if (finished) { void Promise.resolve(host.close()).catch(() => {}); return; }
		try {
			proc = deps.spawn({ credential: launch.credential, model: launch.model, systemPrompt: launch.systemPrompt, effort: launch.effort, mcpUrl: host.url, toolNames: launch.tools.map((x) => x.name), cwd: launch.cwd, resume: target.sessionId, fork: true });
		} catch { finish("failed", "start"); return; }
		proc.onLine((v) => {
			if (finished) return;
			if (v?.type === "system" && v.subtype === "init") { if (deps.isSessionId(v.session_id)) forkId = v.session_id; return; }
			if (v?.type === "rate_limit_event") { noteRateLimit(v.rate_limit_info); return; }
			if (v?.type === "stream_event") {
				mapper.handle(v.event);
				if (!finished && mapper.finished && mapper.message.stopReason === "error") finish("failed", "error");
				return;
			}
			if (v?.type === "result") {
				if (v.is_error) finish("failed", "error");
				else if (!mapper.started) finish("failed", "empty");
				else finish("ok");
			}
		});
		proc.onExit(() => finish("failed", "exit"));
		try { proc.write({ type: "user", message: { role: "user", content: [{ type: "text", text: PING_PROMPT }] } }); } catch { finish("failed", "write"); }
	}

	/** claude's `resetsAt` (epoch seconds) as ms, or undefined when it is missing or not a number. `Number(null)` and `Number("")` are 0, so those are rejected first. */
	function resetsAtMs(resetsAt: unknown): number | undefined {
		if (resetsAt === undefined || resetsAt === null || resetsAt === "") return undefined;
		const seconds = Number(resetsAt);
		return Number.isFinite(seconds) ? seconds * 1000 : undefined;
	}

	function noteRateLimit(info: any) {
		quota = { status: typeof info?.status === "string" ? info.status : undefined, resetsAtMs: resetsAtMs(info?.resetsAt) };
	}

	function disarm(hard = false) {
		epoch++;
		cancelTimer?.();
		cancelTimer = undefined;
		getTarget = undefined;
		activePing?.abort(hard);
	}

	function arm(next: () => KeepaliveTarget | undefined) {
		disarm();
		if (!settings()?.enabled) return;
		getTarget = next;
		idleSince = warmSince = deps.now();
		schedule();
	}

	return { arm, disarm, noteRateLimit };
}
