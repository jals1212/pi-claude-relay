// Hooks on relay events, configured in `claude-relay-settings.json`. The first event is `quotaLimit`: claude reports a usage limit
// reached (`rejected`) for the 5-hour or the 7-day window. Each hook's `run` is a Pi command (it starts with `/`) whose variables
// (`{resetTime}`, `{resetIn}`, `{window}`, `{resetIso}`) are filled in, run once per reset when the Pi run settles: a command sent while
// Pi streams would reach the model as a plain message instead of running. The same event is emitted on `pi.events` as
// `claude-relay:quota`. Hooks only observe: a failing one is reported and never breaks a turn.

const H = "anthropic-ratelimit-unified-";
export type QuotaWindow = "5h" | "7d";
const WINDOWS: readonly QuotaWindow[] = ["5h", "7d"];
const isWindow = (v: unknown): v is QuotaWindow => typeof v === "string" && (WINDOWS as readonly string[]).includes(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export interface QuotaHook { window?: QuotaWindow; run: string }
export interface HookSettings {
	quotaLimit: QuotaHook[];
	/** Entries that were not a valid hook (shown by `/claude-relay hooks`). */
	ignored: number;
}
export const QUOTA_EVENT = "claude-relay:quota";

/** `hooks.quotaLimit` from the settings file. Missing or malformed: no hooks. An entry needs a `run` starting with `/` and, if present, a `window` of `5h` or `7d`. */
export function toHooks(raw: Record<string, unknown>): HookSettings {
	const h = isObj(raw.hooks) ? raw.hooks : {};
	const list = Array.isArray(h.quotaLimit) ? h.quotaLimit : [];
	const quotaLimit: QuotaHook[] = [];
	for (const item of list) {
		const run = isObj(item) && typeof item.run === "string" ? item.run.trim() : "";
		const window = isObj(item) ? item.window : undefined;
		if (!run.startsWith("/") || run.length < 2 || (window !== undefined && !isWindow(window))) continue;
		quotaLimit.push(window === undefined ? { run } : { window, run });
	}
	return { quotaLimit, ignored: list.length - quotaLimit.length };
}

/** An exhausted quota: the windows that are `rejected` and the latest of their resets (the one that blocks), in epoch seconds. */
export interface QuotaLimit { window: QuotaWindow; windows: QuotaWindow[]; resetsAt: number }

const claimWindow = (claim: string | undefined): QuotaWindow | undefined =>
	claim === "five_hour" ? "5h" : claim?.startsWith("seven_day") ? "7d" : undefined;

/** The exhausted quota the `anthropic-ratelimit-unified-*` headers describe, or undefined (not rejected, no window, no reset still ahead). */
export function quotaLimit(headers: Record<string, string>, nowMs: number): QuotaLimit | undefined {
	const get = (name: string) => headers[H + name];
	if (get("status") !== "rejected") return undefined;
	let windows = WINDOWS.filter((w) => get(`${w}-status`) === "rejected");
	if (!windows.length) { const w = claimWindow(get("representative-claim")); windows = w ? [w] : []; }
	let best: { window: QuotaWindow; resetsAt: number } | undefined;
	for (const w of windows) {
		const raw = get(`${w}-reset`) || get("reset");
		const sec = raw === undefined || raw === "" ? NaN : Number(raw);
		if (Number.isFinite(sec) && (!best || sec > best.resetsAt)) best = { window: w, resetsAt: sec };
	}
	if (!best || best.resetsAt * 1000 <= nowMs) return undefined;
	return { window: best.window, windows, resetsAt: best.resetsAt };
}

export interface QuotaVars { window: QuotaWindow; resetTime: string; resetIn: string; resetIso: string }

const pad = (n: number) => String(n).padStart(2, "0");

/** The values a hook can use. `resetTime` is local `HH:MM` rounded up to the minute; `resetIn` is `/mox`'s relative grammar (`+2h6m`), at least `+1m`. */
export function quotaVars(limit: QuotaLimit, nowMs: number): QuotaVars {
	const ms = limit.resetsAt * 1000;
	const d = new Date(Math.ceil(ms / 60_000) * 60_000);
	const minutes = Math.max(1, Math.ceil((ms - nowMs) / 60_000));
	const h = Math.floor(minutes / 60), m = minutes % 60;
	return {
		window: limit.window,
		resetTime: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
		resetIn: `+${h ? `${h}h` : ""}${m ? `${m}m` : ""}`,
		resetIso: new Date(ms).toISOString(),
	};
}

/** Fills `{resetTime}`, `{resetIn}`, `{window}` and `{resetIso}`; any other `{…}` is left as written. */
export function expandHook(run: string, vars: QuotaVars): string {
	return run.replace(/\{(resetTime|resetIn|window|resetIso)\}/g, (_m, name: keyof QuotaVars) => vars[name]);
}

interface Ui { notify?(message: string, type?: "info" | "warning" | "error"): void }

const NONE = "Claude relay hooks: none configured (add \"hooks\": { \"quotaLimit\": [...] } to claude-relay-settings.json)";
const windowsOf = (hook: QuotaHook) => (hook.window ? hook.window : WINDOWS.join(", "));
const SAMPLE_MS: Record<QuotaWindow, number> = { "5h": 5 * 3600_000, "7d": 7 * 24 * 3600_000 };

export function createHooks(opts: {
	hooks: () => HookSettings;
	/** Runs a Pi command (`pi.sendUserMessage(text, { expandPromptTemplates: true })`); only called while Pi is idle. */
	send: (text: string) => unknown;
	/** `pi.events.emit`. */
	emit?: (name: string, data: unknown) => void;
	now?: () => number;
}) {
	const now = opts.now ?? Date.now;
	let pending: QuotaLimit | undefined;
	let lastFired: string | undefined;
	let lastHeaders: Record<string, string> = {};
	const signature = (l: QuotaLimit) => `${l.windows.join(",")}|${l.resetsAt}`;
	const previewWindow = (h: QuotaHook, window: QuotaWindow): string => {
		const t = now();
		const seen = Number(lastHeaders[H + `${window}-reset`]);
		const resetsAt = Number.isFinite(seen) && seen * 1000 > t ? seen : (t + SAMPLE_MS[window]) / 1000;
		return `quotaLimit (${window}): ${expandHook(h.run, quotaVars({ window, windows: [window], resetsAt }, t))}`;
	};
	/** One line per window the hook fires for: a hook without `window` fires at both limits, so it previews both. */
	const preview = (h: QuotaHook): string => (h.window ? [h.window] : WINDOWS).map((w) => previewWindow(h, w)).join("\n");

	return {
		/** `after_provider_response` headers: remembers an exhausted quota until the run settles; any other status clears it. */
		observe(headers: Record<string, string> | undefined) {
			if (!headers || !headers[H + "status"]) return;
			lastHeaders = headers;
			pending = quotaLimit(headers, now());
		},
		/** `agent_settled` (Pi is idle): runs the hooks of a new exhausted quota, once per reset. */
		settled(ctx: { ui?: Ui } | undefined) {
			const limit = pending;
			pending = undefined;
			if (!limit || limit.resetsAt * 1000 <= now() || signature(limit) === lastFired) return;
			lastFired = signature(limit);
			const vars = quotaVars(limit, now());
			try { opts.emit?.(QUOTA_EVENT, { event: "quotaLimit", windows: limit.windows, resetsAt: limit.resetsAt, ...vars }); } catch { /* a listener must never stop the hooks */ }
			for (const hook of opts.hooks().quotaLimit) {
				if (hook.window && !limit.windows.includes(hook.window)) continue;
				const text = expandHook(hook.run, vars);
				const fail = (e: unknown) => { try { ctx?.ui?.notify?.(`Claude relay hook failed (quotaLimit: ${text}): ${(e as Error)?.message ?? e}`, "warning"); } catch { /* ignore */ } };
				try { Promise.resolve(opts.send(text)).catch(fail); } catch (e) { fail(e); }
			}
		},
		/** `/claude-relay hooks`: the configured hooks. */
		list(): string {
			const { quotaLimit: hooks, ignored } = opts.hooks();
			if (!hooks.length && !ignored) return NONE;
			return [
				"Claude relay hooks:",
				...hooks.map((h) => `quotaLimit (${windowsOf(h)}): ${h.run}`),
				...(ignored ? [`${ignored} invalid quotaLimit ${ignored === 1 ? "entry" : "entries"} ignored (run must be a Pi command starting with /, window 5h or 7d)`] : []),
			].join("\n");
		},
		/** The dry-run lines of one hook (one per window it fires for): its command with the last reset seen for that window (or a sample one); nothing runs. */
		preview,
		/** `/claude-relay hooks test`: what each hook would run; nothing runs. */
		test(): string {
			const hooks = opts.hooks().quotaLimit;
			if (!hooks.length) return NONE;
			return ["Claude relay hooks test (dry run, nothing is run):", ...hooks.map(preview)].join("\n");
		},
	};
}
