// Per-space relay settings, persisted as JSON next to the space's other agent state
// (`<agent home>/claude-relay-settings.json`). Loading never throws: a missing or corrupt file means defaults.
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { statsText, type Stats } from "./stats.ts";
import { timingStateText, type Timing } from "./timing.ts";
import { toHooks, type HookSettings, type QuotaHook } from "./hooks.ts";

export interface NotifySettings {
	/** Pop-up for the approaching-limit warning ("Claude usage warning…"). */
	warning: boolean;
	/** Pop-up for the limit-reached error ("Claude usage limit reached…"). */
	limit: boolean;
}
export type NotifyKind = keyof NotifySettings;
export const DEFAULT_NOTIFY: NotifySettings = { warning: true, limit: true };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function readRaw(file: string): Record<string, unknown> {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		return isObj(raw) ? raw : {};
	} catch {
		return {};
	}
}

function toNotify(raw: Record<string, unknown>): NotifySettings {
	const n = isObj(raw.notify) ? raw.notify : {};
	return {
		warning: typeof n.warning === "boolean" ? n.warning : DEFAULT_NOTIFY.warning,
		limit: typeof n.limit === "boolean" ? n.limit : DEFAULT_NOTIFY.limit,
	};
}

/** Latency timing is opt-in: a missing, unreadable or non-boolean field means off. */
function toTiming(raw: Record<string, unknown>): boolean {
	return raw.timing === true;
}

/** The usage figures in the footer status are on by default: a missing, unreadable or non-boolean `status.usage` means on. */
function toUsageStatus(raw: Record<string, unknown>): boolean {
	const s = isObj(raw.status) ? raw.status : {};
	return typeof s.usage === "boolean" ? s.usage : true;
}

/** When each usage window's reset time shows in the footer: always, only near a limit (a warning), or never. */
export type ResetWhen = "always" | "near" | "never";
export const RESET_WHENS: readonly ResetWhen[] = ["always", "near", "never"];
/** How each usage window's reset time shows in the footer: `(resets in 52m)` or `↻52m`. */
export type ResetFormat = "full" | "compact";
export const RESET_FORMATS: readonly ResetFormat[] = ["full", "compact"];
/** What each usage window's reset time shows in the footer: the time left (`52m`, the default) or the local clock time it resets, on a 12-hour (`5:01 PM`) or 24-hour (`17:01`) clock; another day adds the weekday. */
export type ResetShow = "countdown" | "clock-12h" | "clock-24h";
export const RESET_SHOWS: readonly ResetShow[] = ["countdown", "clock-12h", "clock-24h"];
const oneOf = <T extends string>(values: readonly T[]) => (v: unknown): v is T => typeof v === "string" && (values as readonly string[]).includes(v);
const isResetWhen = oneOf(RESET_WHENS);
const isResetFormat = oneOf(RESET_FORMATS);
const isResetShow = oneOf(RESET_SHOWS);

/** Shown always and in full by default: a missing, unreadable or unknown `status.resetWhen` / `status.resetFormat` means the default. */
function toResetWhen(raw: Record<string, unknown>): ResetWhen {
	const s = isObj(raw.status) ? raw.status : {};
	return isResetWhen(s.resetWhen) ? s.resetWhen : "always";
}
function toResetFormat(raw: Record<string, unknown>): ResetFormat {
	const s = isObj(raw.status) ? raw.status : {};
	return isResetFormat(s.resetFormat) ? s.resetFormat : "full";
}

/** A countdown by default: a missing, unreadable or unknown `status.resetShow` means `countdown`; `clock`, saved by 0.10.0, reads as `clock-24h`. */
function toResetShow(raw: Record<string, unknown>): ResetShow {
	const s = isObj(raw.status) ? raw.status : {};
	if (s.resetShow === "clock") return "clock-24h";
	return isResetShow(s.resetShow) ? s.resetShow : "countdown";
}

/** The footer usage line's prefix: the word `Claude`, the relay symbol `⎍`, the loop `🔁`, the sparkles `✨`, the star `⭐` or the diamond `💠` (emoji that draw as emoji without U+FE0F, so mobile terminals that ignore the variation selector show them too). */
export type StatusLabel = "claude" | "relay" | "loop" | "asterisk" | "star" | "keycap";
export const STATUS_LABELS: readonly StatusLabel[] = ["claude", "relay", "loop", "asterisk", "star", "keycap"];
const isStatusLabel = (v: unknown): v is StatusLabel => typeof v === "string" && (STATUS_LABELS as readonly string[]).includes(v);

/** `Claude` by default: a missing, unreadable or unknown `status.label` means `claude`. */
function toStatusLabel(raw: Record<string, unknown>): StatusLabel {
	const s = isObj(raw.status) ? raw.status : {};
	return isStatusLabel(s.label) ? s.label : "claude";
}

/** The two actions that can have a keyboard shortcut: repaint the usage line now, and show the relay stats (what `/claude-relay stats` shows). */
export type ShortcutAction = "refresh" | "stats";
export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = ["refresh", "stats"];
/** The assigned shortcuts (canonical key ids, see {@link normalizeShortcut}); an action without a key is unassigned. */
export type ShortcutSettings = Partial<Record<ShortcutAction, string>>;

const SHORTCUT_MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;
const SHORTCUT_NAMED_KEYS = ["escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert", "clear", "home", "end", "pageup", "pagedown", "up", "down", "left", "right"];
const SHORTCUT_SYMBOLS = "`-=[]\\;',./!@#$%^&*()_+|~{}:<>?";
const isShortcutKey = (k: string) => /^[a-z0-9]$/.test(k) || /^f([1-9]|1[0-2])$/.test(k) || SHORTCUT_NAMED_KEYS.includes(k) || (k.length === 1 && SHORTCUT_SYMBOLS.includes(k));
const isFunctionKey = (k: string) => /^f([1-9]|1[0-2])$/.test(k);

/** Splits a key id on "+" into modifiers then the key. A trailing "+" is the plus key itself: "+" → ["+"], "ctrl++" → ["ctrl", "+"]. */
function splitKeyId(text: string): string[] {
	if (text === "+") return ["+"];
	if (text.endsWith("++")) return [...text.slice(0, -2).split("+"), "+"];
	return text.split("+");
}

/**
 * Checks a key id the way Pi writes them (`ctrl+r`, `alt+shift+x`, `f6`; modifiers ctrl, shift, alt, super) and returns its canonical form: lowercase
 * (except `pageUp` / `pageDown`), modifiers in the order ctrl, shift, alt, super. A shortcut needs ctrl, alt or super (shift alone would hijack typing),
 * unless it is a function key f1-f12. Input is case-insensitive; a modifier twice or an unknown key is rejected with the reason.
 */
export function normalizeShortcut(input: string): { ok: true; key: string } | { ok: false; reason: string } {
	const text = typeof input === "string" ? input.trim().toLowerCase() : "";
	if (!text) return { ok: false, reason: "The key is empty." };
	const parts = splitKeyId(text);
	if (parts.some((p) => p === "")) return { ok: false, reason: `"${input.trim()}" is not a key Pi can bind: a key is missing.` };
	const key = parts.pop()!;
	const mods = new Set<string>();
	for (const m of parts) {
		if (!(SHORTCUT_MODIFIERS as readonly string[]).includes(m)) return { ok: false, reason: `"${input.trim()}" is not a key Pi can bind: unknown modifier "${m}".` };
		if (mods.has(m)) return { ok: false, reason: `"${input.trim()}" is not a key Pi can bind: modifier ${m} given twice.` };
		mods.add(m);
	}
	if (!isShortcutKey(key)) return { ok: false, reason: `"${input.trim()}" is not a key Pi can bind: "${key}" is not a key.` };
	if (!isFunctionKey(key) && !mods.has("ctrl") && !mods.has("alt") && !mods.has("super")) return { ok: false, reason: "A shortcut needs ctrl, alt or super (or an f1-f12 key)." };
	const name = key === "pageup" ? "pageUp" : key === "pagedown" ? "pageDown" : key;
	return { ok: true, key: [...SHORTCUT_MODIFIERS.filter((m) => mods.has(m)), name].join("+") };
}

/** Unassigned by default: a missing, unreadable or invalid `shortcuts.refresh` / `shortcuts.stats` is ignored. */
function toShortcuts(raw: Record<string, unknown>): ShortcutSettings {
	const s = isObj(raw.shortcuts) ? raw.shortcuts : {};
	const out: ShortcutSettings = {};
	for (const action of SHORTCUT_ACTIONS) {
		const v = s[action];
		const n = typeof v === "string" ? normalizeShortcut(v) : undefined;
		if (n?.ok) out[action] = n.key;
	}
	return out;
}

/** Cache keepalive: pings that keep claude's prompt cache warm while a Pi session is idle. Off by default. */
export interface KeepaliveSettings {
	enabled: boolean;
	/** Minutes of idle time between two pings (Anthropic's cache lives 1 h, so the default stays under it). */
	intervalMinutes: number;
	/** Minutes of idle time after which the pings stop until the next real turn. */
	maxIdleMinutes: number;
}
export const DEFAULT_KEEPALIVE: KeepaliveSettings = { enabled: false, intervalMinutes: 55, maxIdleMinutes: 180 };

/** Longest idle cap: a timer of more than 2^31-1 ms (~35,791 min) would fire at once in Node, so the minutes stop at 24 h. */
export const MAX_KEEPALIVE_MINUTES = 1440;

/** Longest interval between pings: claude's prompt cache lives one hour, and a ping after it expired only rewrites the whole prefix (the keepalive skips it). */
export const MAX_KEEPALIVE_INTERVAL_MINUTES = 59;

/** Each field alone: a missing, unreadable or invalid value (a non-boolean `enabled`, an interval that is not a finite number from 1 to 59, an idle cap that is not one from 1 to 1440) means that field's default. */
function toKeepalive(raw: Record<string, unknown>): KeepaliveSettings {
	const k = isObj(raw.keepalive) ? raw.keepalive : {};
	const minutes = (v: unknown, max: number, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= max ? v : fallback);
	return {
		enabled: typeof k.enabled === "boolean" ? k.enabled : DEFAULT_KEEPALIVE.enabled,
		intervalMinutes: minutes(k.intervalMinutes, MAX_KEEPALIVE_INTERVAL_MINUTES, DEFAULT_KEEPALIVE.intervalMinutes),
		maxIdleMinutes: minutes(k.maxIdleMinutes, MAX_KEEPALIVE_MINUTES, DEFAULT_KEEPALIVE.maxIdleMinutes),
	};
}

export interface Settings {
	/** Current values (a copy). */
	notify(): NotifySettings;
	/** Updates the in-memory value and persists; returns false when the file could not be written. */
	setNotify(kind: NotifyKind, on: boolean): boolean;
	/** Whether per-request latency timing is on (default off). A plain boolean read: it is checked on every request. */
	timing(): boolean;
	/** Updates the in-memory value and persists; returns false when the file could not be written. */
	setTiming(on: boolean): boolean;
	/** The cache keepalive settings (a copy; default off). Read when a session goes idle and whenever a ping is due. */
	keepalive(): KeepaliveSettings;
	/** Switches the keepalive; only `enabled` is written, the block's other fields are kept. Updates the in-memory value and persists; returns false when the file could not be written. */
	setKeepalive(on: boolean): boolean;
	/** Whether the Claude usage figures (`Claude 5h 48% · 7d 73%`) are shown in the footer status (default on). Read on every response. */
	usageStatus(): boolean;
	/** Updates the in-memory value and persists; returns false when the file could not be written. */
	setUsageStatus(on: boolean): boolean;
	/** When the usage windows' reset times show in the footer status (default `always`). Read on every response. */
	resetWhen(): ResetWhen;
	/** Updates the in-memory value and persists; returns false when the file could not be written. */
	setResetWhen(when: ResetWhen): boolean;
	/** How the usage windows' reset times show in the footer status (default `full`). Read on every response. */
	resetFormat(): ResetFormat;
	/** Updates the in-memory value and persists; returns false when the file could not be written. */
	setResetFormat(format: ResetFormat): boolean;
	/** What the usage windows' reset times show in the footer status: `countdown` (default) or `clock` time. Read on every response. */
	resetShow(): ResetShow;
	/** Updates the in-memory value and persists; returns false when the file could not be written. */
	setResetShow(show: ResetShow): boolean;
	/** The usage line's prefix in the footer status (default `claude`). Read on every response. */
	statusLabel(): StatusLabel;
	/** Updates the in-memory value and persists; returns false when the file could not be written. */
	setStatusLabel(label: StatusLabel): boolean;
	/** The assigned keyboard shortcuts (`shortcuts.refresh`, `shortcuts.stats`; a copy, none by default). Read when the extension loads: a change applies after `/reload`. */
	shortcuts(): ShortcutSettings;
	/** Assigns (a key id, normalized with {@link normalizeShortcut}) or clears (`undefined`) the shortcut of an action. An invalid key returns false and changes nothing. Updates the in-memory value and persists; returns false when the file could not be written. */
	setShortcut(action: ShortcutAction, key: string | undefined): boolean;
	/** The configured hooks (`hooks.quotaLimit`; a copy, empty by default). Read on every settle; a hand edit of the file applies after a restart or `/reload`. */
	hooks(): HookSettings;
	/**
	 * Changes `hooks.quotaLimit` (the hooks editor). A function is applied to the valid hooks the file has at save time (re-read then, so a hook added by hand
	 * or by another Pi process since load is kept); returning undefined changes nothing and returns false. An array replaces them. The in-memory hooks become
	 * what was written, so they apply without a restart. Every other key, other keys inside `hooks` and entries that were not valid hooks are kept in the
	 * file. Persists; returns false when nothing was written (the in-memory hooks still change, until restart, when only the file could not be written).
	 */
	setHooks(update: QuotaHook[] | ((current: QuotaHook[]) => QuotaHook[] | undefined)): boolean;
}

/** Temp file in the same directory (0600), then rename: readers never see a half-written file. */
function writeAtomic(file: string, text: string) {
	const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
		chmodSync(tmp, 0o600);
		renameSync(tmp, file);
	} catch (e) {
		try { unlinkSync(tmp); } catch { /* never created or already moved */ }
		throw e;
	}
}

export function createSettings(file: string): Settings {
	const loaded = readRaw(file);
	const notify = toNotify(loaded);
	let timing = toTiming(loaded);
	let keepalive = toKeepalive(loaded);
	let usageStatus = toUsageStatus(loaded);
	let resetWhen = toResetWhen(loaded);
	let resetFormat = toResetFormat(loaded);
	let resetShow = toResetShow(loaded);
	let statusLabel = toStatusLabel(loaded);
	let shortcuts = toShortcuts(loaded);
	let hooks = toHooks(loaded);
	/**
	 * Re-reads the file (another Pi process may have changed another switch) and writes `change(raw)` over it, keeping every other key.
	 * `change` returning undefined writes nothing (false). `sync` takes the saved values back only for the setting being changed: another setting whose own save failed keeps its in-memory value.
	 */
	function persist(change: (raw: Record<string, unknown>) => Record<string, unknown> | undefined, sync: (merged: Record<string, unknown>) => void): boolean {
		try {
			mkdirSync(dirname(file), { recursive: true });
			let isLink = false;
			try { isLink = lstatSync(file).isSymbolicLink(); } catch { /* missing file: fine */ }
			if (isLink) return false; // never write through (or replace) a symlinked settings file
			const merged = change(readRaw(file));
			if (!merged) return false;
			writeAtomic(file, JSON.stringify(merged, null, 2) + "\n");
			sync(merged);
			return true;
		} catch {
			return false;
		}
	}
	return {
		notify: () => ({ ...notify }),
		setNotify(kind, on) {
			notify[kind] = on;
			// Another Pi process may have changed the other switch since we loaded: change only ours.
			return persist(
				(raw) => ({ ...raw, notify: { ...(isObj(raw.notify) ? raw.notify : {}), ...toNotify(raw), [kind]: on } }),
				(merged) => { Object.assign(notify, toNotify(merged)); },
			);
		},
		timing: () => timing,
		setTiming(on) {
			timing = on;
			return persist((raw) => ({ ...raw, timing: on }), (merged) => { timing = toTiming(merged); });
		},
		keepalive: () => ({ ...keepalive }),
		setKeepalive(on) {
			keepalive = { ...keepalive, enabled: on };
			return persist(
				(raw) => ({ ...raw, keepalive: { ...(isObj(raw.keepalive) ? raw.keepalive : {}), enabled: on } }),
				(merged) => { keepalive = toKeepalive(merged); },
			);
		},
		usageStatus: () => usageStatus,
		setUsageStatus(on) {
			usageStatus = on;
			return persist(
				(raw) => ({ ...raw, status: { ...(isObj(raw.status) ? raw.status : {}), usage: on } }),
				(merged) => { usageStatus = toUsageStatus(merged); },
			);
		},
		resetWhen: () => resetWhen,
		setResetWhen(when) {
			resetWhen = when;
			return persist(
				(raw) => ({ ...raw, status: { ...(isObj(raw.status) ? raw.status : {}), resetWhen: when } }),
				(merged) => { resetWhen = toResetWhen(merged); },
			);
		},
		resetFormat: () => resetFormat,
		setResetFormat(format) {
			resetFormat = format;
			return persist(
				(raw) => ({ ...raw, status: { ...(isObj(raw.status) ? raw.status : {}), resetFormat: format } }),
				(merged) => { resetFormat = toResetFormat(merged); },
			);
		},
		resetShow: () => resetShow,
		setResetShow(show) {
			resetShow = show;
			return persist(
				(raw) => ({ ...raw, status: { ...(isObj(raw.status) ? raw.status : {}), resetShow: show } }),
				(merged) => { resetShow = toResetShow(merged); },
			);
		},
		statusLabel: () => statusLabel,
		setStatusLabel(label) {
			statusLabel = label;
			return persist(
				(raw) => ({ ...raw, status: { ...(isObj(raw.status) ? raw.status : {}), label } }),
				(merged) => { statusLabel = toStatusLabel(merged); },
			);
		},
		shortcuts: () => ({ ...shortcuts }),
		setShortcut(action, key) {
			const n = key === undefined ? undefined : normalizeShortcut(key);
			if (n && !n.ok) return false;
			const value = n?.key;
			shortcuts = { ...shortcuts };
			if (value === undefined) delete shortcuts[action]; else shortcuts[action] = value;
			return persist(
				(raw) => {
					const block = { ...(isObj(raw.shortcuts) ? raw.shortcuts : {}) };
					if (value === undefined) delete block[action]; else block[action] = value;
					const { shortcuts: _old, ...rest } = raw;
					return Object.keys(block).length ? { ...rest, shortcuts: block } : rest;
				},
				(merged) => { shortcuts = { ...shortcuts, [action]: toShortcuts(merged)[action] }; if (shortcuts[action] === undefined) delete shortcuts[action]; },
			);
		},
		hooks: () => ({ quotaLimit: hooks.quotaLimit.map((h) => ({ ...h })), ignored: hooks.ignored }),
		setHooks(update) {
			const apply = (current: QuotaHook[]) => (typeof update === "function" ? update(current.map((h) => ({ ...h }))) : update)?.map((h) => ({ ...h }));
			let aborted = false;
			const saved = persist(
				(raw) => {
					const h = isObj(raw.hooks) ? raw.hooks : {};
					const next = apply(toHooks(raw).quotaLimit);
					if (!next) { aborted = true; return undefined; }
					// Entries the relay ignores (not a Pi command, bad window) are not the editor's to drop: they stay after the valid ones.
					const invalid = (Array.isArray(h.quotaLimit) ? h.quotaLimit : []).filter((item) => toHooks({ hooks: { quotaLimit: [item] } }).quotaLimit.length === 0);
					return { ...raw, hooks: { ...h, quotaLimit: [...next, ...invalid] } };
				},
				(merged) => { hooks = toHooks(merged); },
			);
			// The file could not be written (symlink, no permission): the change applies to the hooks in memory until restart.
			if (!saved && !aborted) {
				const next = apply(hooks.quotaLimit);
				if (next) hooks = { quotaLimit: next, ignored: hooks.ignored };
			}
			return saved;
		},
	};
}

export const notifyStateLine = (n: NotifySettings) => `Claude relay notifications: warning ${n.warning ? "on" : "off"}, limit ${n.limit ? "on" : "off"}`;
export const usageStatusStateLine = (on: boolean) => `Claude relay usage in status bar: ${on ? "on" : "off"}`;
export const resetStateLine = (when: ResetWhen, format: ResetFormat, show: ResetShow) => `Claude relay reset time in status bar: ${when}, ${format}, ${show}`;
export const keepaliveStateLine = (k: KeepaliveSettings) => `Claude relay cache keepalive: ${k.enabled ? "on" : "off"} (a ping every ${k.intervalMinutes} min of idle time, up to ${k.maxIdleMinutes} min)`;
export const statusLabelStateLine = (label: StatusLabel) => `Claude relay status bar label: ${label}`;
export const COMMAND_USAGE = "Usage: /claude-relay stats (default) | settings | notify [warning|limit] [on|off] | timing [on|off] | status [on|off] | refresh | reset [when always|near|never] [format full|compact] [show countdown|clock-12h|clock-24h] | label [claude|relay|loop|asterisk|star|keycap] | keepalive [on|off] | hooks [test|edit]";

/** What `/claude-relay refresh` (and the refresh shortcut, when it has something to say) tells for each result of repainting the usage line. */
export const refreshMessage = (result: "painted" | "no-usage" | "usage-off") => result === "painted" ? "Claude relay: footer refreshed."
	: result === "no-usage" ? "Claude relay: no usage seen yet; it shows after the first response."
	: "Claude relay: usage in the status bar is off; turn it on with /claude-relay status on.";

interface NotifyUi { notify?(message: string, type?: "info" | "warning" | "error"): void }

/** Handler for `/claude-relay <args>`. */
export function runRelayCommand(args: string, settings: Settings, ui: NotifyUi | undefined, stats?: Pick<Stats, "summary">, timing?: Pick<Timing, "file" | "summary">, onUsageStatus?: () => void, hooks?: { list(): string; test(): string }, refresh?: () => "painted" | "no-usage" | "usage-off"): void {
	// `onUsageStatus` repaints the footer; it runs after any footer setting (`status`, `reset`, `label`) changed.
	// `refresh` repaints the usage line now (`/claude-relay refresh`) and reports what it did.
	const say = (message: string, type: "info" | "warning") => { try { ui?.notify?.(message, type); } catch { /* UI problems never break a command */ } };
	const [cmd, kind, value, ...rest] = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (cmd === "stats" && (stats || timing) && kind === undefined) return say(statsText(stats?.summary(), timing && { on: settings.timing(), summary: timing.summary() }), "info");
	if (cmd === "timing") {
		if (kind === undefined) return say(timingStateText(settings.timing(), timing?.file), "info");
		if ((kind !== "on" && kind !== "off") || value !== undefined) return say(COMMAND_USAGE, "warning");
		const saved = settings.setTiming(kind === "on");
		say(timingStateText(settings.timing(), timing?.file), "info");
		if (!saved) say("Could not save the setting; it applies until Pi restarts.", "warning");
		return;
	}
	if (cmd === "keepalive") {
		if (kind === undefined) return say(keepaliveStateLine(settings.keepalive()), "info");
		if ((kind !== "on" && kind !== "off") || value !== undefined) return say(COMMAND_USAGE, "warning");
		const saved = settings.setKeepalive(kind === "on");
		say(keepaliveStateLine(settings.keepalive()), "info");
		if (!saved) say("Could not save the setting; it applies until Pi restarts.", "warning");
		return;
	}
	if (cmd === "status") {
		if (kind === undefined) return say(usageStatusStateLine(settings.usageStatus()), "info");
		if ((kind !== "on" && kind !== "off") || value !== undefined) return say(COMMAND_USAGE, "warning");
		const saved = settings.setUsageStatus(kind === "on");
		try { onUsageStatus?.(); } catch { /* the footer must never break a command */ }
		say(usageStatusStateLine(settings.usageStatus()), "info");
		if (!saved) say("Could not save the setting; it applies until Pi restarts.", "warning");
		return;
	}
	if (cmd === "refresh") {
		if (!refresh || kind !== undefined) return say(COMMAND_USAGE, "warning");
		let result: ReturnType<typeof refresh>;
		try { result = refresh(); } catch { return; /* the footer must never break a command */ }
		return say(refreshMessage(result), "info");
	}
	if (cmd === "reset") {
		const state = () => resetStateLine(settings.resetWhen(), settings.resetFormat(), settings.resetShow());
		if (kind === undefined) return say(state(), "info");
		const valid = rest.length === 0 && ((kind === "when" && isResetWhen(value)) || (kind === "format" && isResetFormat(value)) || (kind === "show" && isResetShow(value)));
		if (!valid) return say(COMMAND_USAGE, "warning");
		const saved = kind === "when" ? settings.setResetWhen(value as ResetWhen) : kind === "format" ? settings.setResetFormat(value as ResetFormat) : settings.setResetShow(value as ResetShow);
		try { onUsageStatus?.(); } catch { /* the footer must never break a command */ }
		say(state(), "info");
		if (!saved) say("Could not save the setting; it applies until Pi restarts.", "warning");
		return;
	}
	if (cmd === "label") {
		if (kind === undefined) return say(statusLabelStateLine(settings.statusLabel()), "info");
		if (!isStatusLabel(kind) || value !== undefined) return say(COMMAND_USAGE, "warning");
		const saved = settings.setStatusLabel(kind);
		try { onUsageStatus?.(); } catch { /* the footer must never break a command */ }
		say(statusLabelStateLine(settings.statusLabel()), "info");
		if (!saved) say("Could not save the setting; it applies until Pi restarts.", "warning");
		return;
	}
	if (cmd === "hooks") {
		if (!hooks || value !== undefined || (kind !== undefined && kind !== "test")) return say(COMMAND_USAGE, "warning");
		return say(kind === "test" ? hooks.test() : hooks.list(), "info");
	}
	if (cmd !== "notify") return say(COMMAND_USAGE, "warning");
	if (kind === undefined) return say(notifyStateLine(settings.notify()), "info");
	if ((kind !== "warning" && kind !== "limit") || (value !== "on" && value !== "off") || rest.length) return say(COMMAND_USAGE, "warning");
	const saved = settings.setNotify(kind, value === "on");
	say(notifyStateLine(settings.notify()), "info");
	if (!saved) say("Could not save the setting; it applies until Pi restarts.", "warning");
}

/** Completions for the text after `/claude-relay `. */
export function relayArgumentCompletions(prefix: string): { value: string; label: string }[] | null {
	const parts = prefix.split(/\s+/);
	const last = parts.pop() ?? "";
	const head = parts.join(" ");
	const options = parts.length === 0 ? ["stats", "settings", "notify", "timing", "status", "refresh", "reset", "label", "keepalive", "hooks"]
		: parts.length === 1 && parts[0] === "hooks" ? ["test", "edit"]
		: parts.length === 1 && (parts[0] === "timing" || parts[0] === "status" || parts[0] === "keepalive") ? ["on", "off"]
		: parts.length === 1 && parts[0] === "reset" ? ["when", "format", "show"]
		: parts.length === 2 && parts[0] === "reset" && parts[1] === "when" ? [...RESET_WHENS]
		: parts.length === 2 && parts[0] === "reset" && parts[1] === "format" ? [...RESET_FORMATS]
		: parts.length === 2 && parts[0] === "reset" && parts[1] === "show" ? [...RESET_SHOWS]
		: parts.length === 1 && parts[0] === "label" ? [...STATUS_LABELS]
		: parts.length === 1 && parts[0] === "notify" ? ["warning", "limit"]
		: parts.length === 2 && parts[0] === "notify" && (parts[1] === "warning" || parts[1] === "limit") ? ["on", "off"]
		: [];
	const items = options.filter((o) => o.startsWith(last)).map((o) => ({ value: head ? `${head} ${o}` : o, label: o }));
	return items.length ? items : null;
}
