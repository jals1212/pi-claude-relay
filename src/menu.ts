// `/claude-relay settings` opens a settings menu in Pi's own /settings style (pi-tui `SettingsList`).
// No runtime Pi imports here: the pi-tui pieces are loaded lazily (`loadTuiLib`) and injected, so the item list and the
// toggle handling are unit-testable without a terminal, and a Pi without a usable TUI falls back to the text command.
import { createStandardMenu } from "./menu-standard.ts";
import { normalizeShortcut, RESET_FORMATS, RESET_SHOWS, RESET_WHENS, STATUS_LABELS, type NotifyKind, type ResetFormat, type ResetShow, type ResetWhen, type Settings, type ShortcutAction, type StatusLabel } from "./settings.ts";
import { statsText, type Stats } from "./stats.ts";
import type { Timing } from "./timing.ts";

export interface MenuItem {
	id: string;
	label: string;
	description?: string;
	currentValue: string;
	values?: string[];
	submenu?: (currentValue: string, done: (selectedValue?: string) => void) => { render(width: number): string[]; invalidate(): void; handleInput(data: string): void };
}

/** The pi-tui / pi-coding-agent pieces the menu needs. */
export interface TuiLib {
	SettingsList: new (items: MenuItem[], maxVisible: number, theme: unknown, onChange: (id: string, value: string) => void, onCancel: () => void) => {
		capturesViewportInput?: boolean;
		render(width: number): readonly string[];
		invalidate(): void;
		handleInput?(data: string): void;
		handleMouse?(event: unknown): unknown;
	};
	getSettingsListTheme(): unknown;
	truncateToWidth(text: string, width: number, ellipsis?: string): string;
	/** pi-tui's key parser (`"\x12"` → `"ctrl+r"`); the shortcut screens capture keys with it. Missing: they say they cannot capture keys. */
	parseKey?(data: string): string | undefined;
	/** pi-tui's key matcher (`matchesKey("\r", "enter")`); the menu uses it to tell Enter (save) from Space (preview). Missing: raw "\r" / "\n" is Enter. */
	matchesKey?(data: string, keyId: string): boolean;
	/** pi-tui's key-release test (Kitty keyboard protocol); a release is ignored by the shortcut screens. */
	isKeyRelease?(data: string): boolean;
}

/** Loads the TUI pieces from the host Pi; a failure means "no menu" (the caller falls back to text). */
export async function loadTuiLib(): Promise<TuiLib> {
	const [tui, pi] = await Promise.all([import("@earendil-works/pi-tui"), import("@earendil-works/pi-coding-agent")]);
	return { SettingsList: tui.SettingsList as any, truncateToWidth: tui.truncateToWidth as any, getSettingsListTheme: pi.getSettingsListTheme as any, parseKey: tui.parseKey as any, matchesKey: tui.matchesKey as any, isKeyRelease: tui.isKeyRelease as any };
}

export const MENU_IDS = { warning: "notify.warning", limit: "notify.limit", usage: "status.usage", resetWhen: "status.resetWhen", resetFormat: "status.resetFormat", resetShow: "status.resetShow", label: "status.label", refreshShortcut: "shortcuts.refresh", statsShortcut: "shortcuts.stats", timing: "timing", keepalive: "keepalive", hooks: "hooks", stats: "stats" } as const;
const onOff = (on: boolean) => (on ? "on" : "off");

export interface MenuDeps {
	settings: Settings;
	stats?: Pick<Stats, "summary">;
	timing?: Pick<Timing, "file" | "summary">;
	/** Called after the usage-in-status-bar switch, the reset-time settings or the label changed (saved or not), so the live footer follows at once. */
	onUsageStatus?: () => void;
	/** Opens the hooks editor. Wired: the menu has a "Hooks" item that closes the menu and then runs it (the editor's dialogs cannot open inside the menu component). */
	editHooks?: () => Promise<void>;
	/** Where the shortcut screens say what they did (an info notice, or a warning when the save failed). `openRelayMenu` defaults it to the UI's `notify`. */
	notify?: (message: string, type: "info" | "warning") => void;
	/** Defaults to `loadTuiLib`. */
	loadLib?: () => Promise<TuiLib>;
}

/** What a read-only entry shows once opened: any key goes back. */
function infoView(lines: () => string[], truncate: TuiLib["truncateToWidth"]): NonNullable<MenuItem["submenu"]> {
	return (_current, done) => {
		const text = lines();
		return {
			render: (width) => [...text, "", "(any key to go back)"].map((l) => truncate(`  ${l}`, Math.max(1, width))),
			invalidate() {},
			handleInput() { done(); },
		};
	};
}

const SHORTCUT_NAMES: Record<ShortcutAction, string> = { refresh: "refresh", stats: "stats" };

/** The screen that captures a key combination for one shortcut action and saves it (Esc cancels, Backspace or Delete clears; an invalid key shows why and waits for another). */
function shortcutView(action: ShortcutAction, d: MenuDeps, truncate: TuiLib["truncateToWidth"], keys: Pick<TuiLib, "parseKey" | "isKeyRelease">): NonNullable<MenuItem["submenu"]> {
	const name = SHORTCUT_NAMES[action];
	const other: ShortcutAction = action === "refresh" ? "stats" : "refresh";
	const say = (message: string, type: "info" | "warning") => { try { d.notify?.(message, type); } catch { /* UI problems never break the menu */ } };
	return (_current, done) => {
		let message: string | undefined;
		const save = (key: string | undefined) => {
			let saved: boolean;
			try { saved = d.settings.setShortcut(action, key); } catch { saved = false; }
			if (saved) say(`Claude relay ${name} shortcut: ${key ?? "none"}. Run /reload to apply it.`, "info");
			else say("Could not save the shortcut; it will not apply after /reload.", "warning");
			done(key ?? "none");
		};
		return {
			render: (width) => {
				const lines = keys.parseKey
					? [`Press the key combination for ${name} (Esc cancels, Backspace or Delete clears)`, `Now: ${d.settings.shortcuts()[action] ?? "none"}`, ...(message ? ["", message] : [])]
					: [`This Pi's key reader is not available: the relay cannot capture keys here. Set shortcuts.${action} in the settings file instead.`, "", "(any key to go back)"];
				return lines.map((l) => truncate(`  ${l}`, Math.max(1, width)));
			},
			invalidate() {},
			handleInput(data) {
				if (!keys.parseKey) return done();
				try {
					if (keys.isKeyRelease?.(data)) return;
					const key = keys.parseKey(data);
					if (key === undefined) { message = "That key is not recognized; try another."; return; }
					if (key === "escape") return done();
					const current = d.settings.shortcuts()[action];
					if (key === "backspace" || key === "delete") return current === undefined ? done() : save(undefined);
					const n = normalizeShortcut(key);
					if (!n.ok) { message = n.reason; return; }
					if (n.key === d.settings.shortcuts()[other]) { message = `${n.key} is already used by the ${SHORTCUT_NAMES[other]} shortcut; press another key.`; return; }
					if (n.key === current) return done();
					save(n.key);
				} catch { message = "That key could not be used; try another."; }
			},
		};
	};
}

export function menuItems(d: MenuDeps, truncate: TuiLib["truncateToWidth"], closeForHooks?: () => void, keys: Pick<TuiLib, "parseKey" | "isKeyRelease"> = {}): MenuItem[] {
	const notify = d.settings.notify();
	const keepalive = d.settings.keepalive();
	const items: MenuItem[] = [
		{ id: MENU_IDS.warning, label: "Usage warning pop-up", description: "Pop-up when you approach a Claude usage limit.", currentValue: onOff(notify.warning), values: ["on", "off"] },
		{ id: MENU_IDS.limit, label: "Usage limit pop-up", description: "Pop-up when a Claude usage limit is reached.", currentValue: onOff(notify.limit), values: ["on", "off"] },
		{ id: MENU_IDS.usage, label: "Usage in status bar", description: "Show Claude usage (5h / 7d) in the footer status. Off shows the login line instead; pop-ups are not affected.", currentValue: onOff(d.settings.usageStatus()), values: ["on", "off"] },
		{ id: MENU_IDS.resetWhen, label: "Reset time in status bar", description: "When each usage window shows when it resets: always, only near a limit, or never. A reached limit always shows it.", currentValue: d.settings.resetWhen(), values: [...RESET_WHENS] },
		{ id: MENU_IDS.resetFormat, label: "Reset time format", description: "full \"5h 63% (resets in 52m)\" or compact \"5h 63% ↻52m\".", currentValue: d.settings.resetFormat(), values: [...RESET_FORMATS] },
		{ id: MENU_IDS.resetShow, label: "Reset time shows", description: "What a reset time shows: countdown \"(resets in 52m)\" / \"↻52m\", or clock \"(resets at 17:01)\" / \"↻17:01\" (local time; another day adds the weekday).", currentValue: d.settings.resetShow(), values: [...RESET_SHOWS] },
		{ id: MENU_IDS.label, label: "Status bar label", description: "Prefix of the usage line: claude \"Claude 5h …\", relay \"⎍ 5h …\", loop \"🔁 5h …\", asterisk \"✨ 5h …\", star \"⭐ 5h …\", or keycap \"💠 5h …\".", currentValue: d.settings.statusLabel(), values: [...STATUS_LABELS] },
		{ id: MENU_IDS.refreshShortcut, label: "Refresh shortcut", description: "Key that repaints the usage line in the footer now. Enter, then press the key combination (ctrl, alt or super plus a key, or f1-f12); Backspace clears it. Applies after /reload.", currentValue: d.settings.shortcuts().refresh ?? "none", submenu: shortcutView("refresh", d, truncate, keys) },
		{ id: MENU_IDS.statsShortcut, label: "Stats shortcut", description: "Key that shows the relay stats (prompt cache, process starts, latency) like /claude-relay stats. Enter, then press the key combination (ctrl, alt or super plus a key, or f1-f12); Backspace clears it. Applies after /reload.", currentValue: d.settings.shortcuts().stats ?? "none", submenu: shortcutView("stats", d, truncate, keys) },
		{ id: MENU_IDS.timing, label: "Latency timing", description: `Record per-request latency (no prompt text) to ${d.timing?.file ?? "<agent home>/claude-relay-timing.jsonl"}. Off by default.`, currentValue: onOff(d.settings.timing()), values: ["on", "off"] },
		{ id: MENU_IDS.keepalive, label: "Cache keepalive", description: `Keep claude's prompt cache warm while a session is idle: a ping every ${keepalive.intervalMinutes} min, up to ${keepalive.maxIdleMinutes} min. Off by default.`, currentValue: onOff(keepalive.enabled), values: ["on", "off"] },
	];
	if (d.editHooks) {
		const count = d.settings.hooks().quotaLimit.length;
		items.push({
			id: MENU_IDS.hooks, label: "Hooks", description: "Pi commands to run when a Claude usage limit is reached (for example /mox at the reset time). Enter to edit them: the menu closes and the editor opens.",
			currentValue: count ? `${count} configured` : "none",
			// Enter closes the menu (the editor then opens from `openRelayMenu`); the submenu itself shows nothing.
			submenu: () => { closeForHooks?.(); return { render: () => [], invalidate() {}, handleInput() {} }; },
		});
	}
	// One view for both sources, shown whenever either is wired; statsText leaves out the part whose source is missing.
	if (d.stats || d.timing) {
		const { stats, timing, settings } = d;
		items.push({ id: MENU_IDS.stats, label: "Stats", description: "Prompt cache and, while latency timing is on, latency and output rate. Enter to view.", currentValue: "view", submenu: infoView(() => statsText(stats?.summary(), timing && { on: settings.timing(), summary: timing.summary() }).split("\n"), truncate) });
	}
	return items;
}

/** Applies a value chosen in the menu through the Settings object (which persists it). Returns false when it could not be saved, undefined for an unknown id. */
export function applyMenuChange(id: string, value: string, settings: Settings): boolean | undefined {
	if (id === MENU_IDS.label) return (STATUS_LABELS as readonly string[]).includes(value) ? settings.setStatusLabel(value as StatusLabel) : undefined;
	if (id === MENU_IDS.resetWhen) return (RESET_WHENS as readonly string[]).includes(value) ? settings.setResetWhen(value as ResetWhen) : undefined;
	if (id === MENU_IDS.resetFormat) return (RESET_FORMATS as readonly string[]).includes(value) ? settings.setResetFormat(value as ResetFormat) : undefined;
	if (id === MENU_IDS.resetShow) return (RESET_SHOWS as readonly string[]).includes(value) ? settings.setResetShow(value as ResetShow) : undefined;
	if (value !== "on" && value !== "off") return undefined;
	const on = value === "on";
	if (id === MENU_IDS.timing) return settings.setTiming(on);
	if (id === MENU_IDS.usage) return settings.setUsageStatus(on);
	if (id === MENU_IDS.keepalive) return settings.setKeepalive(on);
	const kind: NotifyKind | undefined = id === MENU_IDS.warning ? "warning" : id === MENU_IDS.limit ? "limit" : undefined;
	return kind ? settings.setNotify(kind, on) : undefined;
}

interface MenuUi {
	custom?(factory: (tui: any, theme: any, keybindings: any, done: (result: undefined) => void) => unknown): Promise<unknown>;
	notify?(message: string, type?: "info" | "warning" | "error"): void;
}
export interface MenuCtx { ui?: MenuUi; hasUI?: boolean; mode?: string }

/** The menu needs the interactive terminal UI: not print/JSON/RPC mode and a `custom()` that can show a component. */
export function canOpenMenu(ctx: MenuCtx | undefined): boolean {
	return !!ctx && typeof ctx.ui?.custom === "function" && ctx.hasUI !== false && (ctx.mode === undefined || ctx.mode === "tui");
}

/** Opens the menu; resolves true once it was shown and closed, false when it is not available (the caller prints text instead). Never throws. */
export async function openRelayMenu(ctx: MenuCtx | undefined, d: MenuDeps): Promise<boolean> {
	if (!canOpenMenu(ctx)) return false;
	try {
		const lib = await (d.loadLib ?? loadTuiLib)();
		const ui = ctx!.ui!;
		let editHooks = false;
		const deps: MenuDeps = { ...d, notify: d.notify ?? ((message, type) => ui.notify?.(message, type)) };
		await ui.custom!((tui, theme, _keybindings, done) => {
			const items = menuItems(deps, lib.truncateToWidth, () => { editHooks = true; done(undefined); }, lib);
			const listTheme: any = lib.getSettingsListTheme();
			// Menu standard (src/menu-standard.ts): Space previews a value, Enter saves it; `save` is what the list's own onChange did before.
			const save = (id: string, value: string) => {
				let saved: boolean | undefined;
				try { saved = applyMenuChange(id, value, d.settings); } catch { saved = false; }
				if ((id === MENU_IDS.usage || id === MENU_IDS.resetWhen || id === MENU_IDS.resetFormat || id === MENU_IDS.resetShow || id === MENU_IDS.label) && saved !== undefined) { try { d.onUsageStatus?.(); } catch { /* the footer must never break the menu */ } }
				if (saved === false) { try { ui.notify?.("Could not save the setting; it applies until Pi restarts.", "warning"); } catch { /* ignore */ } }
			};
			const list = createStandardMenu({
				items,
				createList: (view, onChange, onCancel) => new lib.SettingsList(view, Math.min(view.length + 2, 15), listTheme, onChange, onCancel),
				onSave: save,
				onCancel: () => done(undefined),
				// pi-tui's own Enter test when it is available (it also knows the Kitty protocol's Enter); otherwise raw "\r" / "\n".
				isEnter: lib.matchesKey ? (data) => { try { return lib.matchesKey!(data, "enter"); } catch { return false; } } : undefined,
				hint: (text) => (typeof listTheme?.hint === "function" ? listTheme.hint(text) : text),
			});
			const title = "Claude relay settings";
			return {
				get capturesViewportInput() { return list.capturesViewportInput; },
				render: (width: number) => [theme?.fg ? theme.fg("accent", theme.bold ? theme.bold(title) : title) : title, "", ...list.render(width)],
				invalidate: () => list.invalidate(),
				handleInput: (data: string) => { list.handleInput(data); tui?.requestRender?.(); },
				// Wheel scroll and click-to-select reach the list as in Pi's own /settings (a click on an on/off item previews it, like Space).
				// The TUI redraws from the returned result (move/hover default to no redraw), so no render is requested here: pointer moves stay free.
				handleMouse: (event: unknown) => list.handleMouse(event),
			};
		});
		if (editHooks) { try { await d.editHooks?.(); } catch { /* the editor reports its own problems; it never breaks the menu */ } }
		return true;
	} catch (error) {
		// Say why: a silent fallback hides a host change (e.g. pi-tui no longer resolving) behind the text output.
		const reason = error instanceof Error ? error.message : String(error);
		try { ctx!.ui!.notify?.(`Claude relay settings menu unavailable (${reason}); showing text instead.`, "warning"); } catch { /* ignore */ }
		return false;
	}
}
