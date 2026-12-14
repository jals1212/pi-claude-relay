import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMenuChange, canOpenMenu, menuItems, openRelayMenu, MENU_IDS, type MenuItem, type TuiLib } from "../src/menu.ts";
import { createSettings } from "../src/settings.ts";
import { createStats } from "../src/stats.ts";
import { createTiming } from "../src/timing.ts";

const truncate: TuiLib["truncateToWidth"] = (text, width) => text.slice(0, width);

/** Stands in for pi-tui's SettingsList: keeps what the menu passed so a test can drive it. */
class FakeList {
	static last: FakeList;
	capturesViewportInput = true;
	inputs: string[] = [];
	items: MenuItem[]; maxVisible: number; theme: unknown; onChange: (id: string, v: string) => void; onCancel: () => void;
	constructor(items: MenuItem[], maxVisible: number, theme: unknown, onChange: (id: string, v: string) => void, onCancel: () => void) {
		this.items = items; this.maxVisible = maxVisible; this.theme = theme; this.onChange = onChange; this.onCancel = onCancel; FakeList.last = this;
	}
	render(width: number) { return this.items.map((i) => `${i.label}: ${i.currentValue}`.slice(0, width)); }
	invalidate() {}
	handleInput(d: string) { this.inputs.push(d); }
	mice: unknown[] = [];
	handleMouse(e: unknown) { this.mice.push(e); return { handled: true }; }
}
/** Stands in for pi-tui's SettingsList as it behaves for real: up/down wrap, Enter and Space both activate (a values item cycles and reports at once, a submenu item opens), Esc cancels. */
class PiLikeList {
	static last: PiLikeList;
	capturesViewportInput = true;
	selectedIndex = 0;
	sub: any = null; subIndex = 0;
	items: MenuItem[]; onChange: (id: string, v: string) => void; onCancel: () => void;
	constructor(items: MenuItem[], _max: number, _theme: unknown, onChange: (id: string, v: string) => void, onCancel: () => void) { this.items = items; this.onChange = onChange; this.onCancel = onCancel; PiLikeList.last = this; }
	render(width: number) { return this.sub ? this.sub.render(width) : [...this.items.map((i, n) => `${n === this.selectedIndex ? ">" : " "} ${i.label}: ${i.currentValue}`), "", "  enter/space to change · escape to cancel"]; }
	invalidate() {}
	handleInput(d: string) {
		if (this.sub) return this.sub.handleInput(d);
		if (d === "\x1b[A") this.selectedIndex = (this.selectedIndex + this.items.length - 1) % this.items.length;
		else if (d === "\x1b[B") this.selectedIndex = (this.selectedIndex + 1) % this.items.length;
		else if (d === "\r" || d === " ") {
			const item = this.items[this.selectedIndex];
			if (item.submenu) { this.sub = item.submenu(item.currentValue, (v) => { if (v !== undefined) { item.currentValue = v; this.onChange(item.id, v); } this.sub = null; }); }
			else if (item.values?.length) { item.currentValue = item.values[(item.values.indexOf(item.currentValue) + 1) % item.values.length]; this.onChange(item.id, item.currentValue); }
		} else if (d === "\x1b") this.onCancel();
	}
}
const piLib: TuiLib = { SettingsList: PiLikeList as any, getSettingsListTheme: () => "THEME", truncateToWidth: truncate };
const lib: TuiLib = { SettingsList: FakeList as any, getSettingsListTheme: () => "THEME", truncateToWidth: truncate };

function rig(over: { ui?: any; mode?: string; hasUI?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "relay-menu-"));
	const file = join(dir, "s.json");
	const settings = createSettings(file);
	const stats = createStats();
	const timing = createTiming({ file: join(dir, "t.jsonl"), enabled: () => settings.timing(), append: async () => {} });
	const notes: [string, string | undefined][] = [];
	let component: any; let closed = 0; let rendered = 0;
	const ctx = {
		mode: over.mode ?? "tui", hasUI: over.hasUI ?? true,
		ui: over.ui ?? {
			notify: (m: string, t?: string) => notes.push([m, t]),
			custom: async (factory: any) => { component = factory({ requestRender: () => rendered++ }, { fg: (_c: string, t: string) => `<${t}>`, bold: (t: string) => t }, {}, () => closed++); return undefined; },
		},
	};
	return { dir, file, settings, stats, timing, notes, ctx, deps: { settings, stats, timing, loadLib: async () => lib }, component: () => component, closed: () => closed, rendered: () => rendered, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("menu items: both pop-ups and timing as on/off toggles with the current values; timing's description names the log file", () => {
	const r = rig();
	try {
		r.settings.setNotify("limit", false);
		const items = menuItems(r.deps, truncate);
		const byId = Object.fromEntries(items.map((i) => [i.id, i]));
		assert.deepEqual([byId[MENU_IDS.warning].label, byId[MENU_IDS.warning].currentValue, byId[MENU_IDS.warning].values], ["Usage warning pop-up", "on", ["on", "off"]]);
		assert.deepEqual([byId[MENU_IDS.limit].label, byId[MENU_IDS.limit].currentValue], ["Usage limit pop-up", "off"]);
		assert.deepEqual([byId[MENU_IDS.timing].label, byId[MENU_IDS.timing].currentValue], ["Latency timing", "off"]);
		assert.ok(byId[MENU_IDS.timing].description!.includes(r.timing.file));
		assert.ok(byId[MENU_IDS.stats].submenu);
		assert.equal(byId[MENU_IDS.stats].label, "Stats");
		assert.equal(items.some((i) => i.label === "Latency summary"), false, "one stats view, no separate latency view");
	} finally { r.done(); }
});

test("the cache keepalive is an on/off menu item (off by default) placed after latency timing and before stats; toggling it keeps the minute settings", () => {
	const r = rig();
	try {
		writeFileSync(r.file, JSON.stringify({ keepalive: { intervalMinutes: 30, maxIdleMinutes: 90 } }));
		const settings = createSettings(r.file);
		const items = menuItems({ ...r.deps, settings }, truncate);
		const ids = items.map((i) => i.id);
		const item = items.find((i) => i.id === MENU_IDS.keepalive)!;
		assert.deepEqual([item.label, item.currentValue, item.values], ["Cache keepalive", "off", ["on", "off"]]);
		assert.ok(item.description!.includes("30 min"));
		assert.deepEqual(ids.slice(-3), [MENU_IDS.timing, MENU_IDS.keepalive, MENU_IDS.stats]);
		assert.equal(applyMenuChange(MENU_IDS.keepalive, "on", settings), true);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { keepalive: { intervalMinutes: 30, maxIdleMinutes: 90, enabled: true } });
		assert.equal(createSettings(r.file).keepalive().enabled, true);
		assert.equal(applyMenuChange(MENU_IDS.keepalive, "maybe", settings), undefined);
		assert.equal(applyMenuChange(MENU_IDS.keepalive, "off", settings), true);
		assert.deepEqual(createSettings(r.file).keepalive(), { enabled: false, intervalMinutes: 30, maxIdleMinutes: 90 });
	} finally { r.done(); }
});

test("toggling an item goes through Settings and persists; an unknown id or value changes nothing", () => {
	const r = rig();
	try {
		assert.equal(applyMenuChange(MENU_IDS.warning, "off", r.settings), true);
		assert.equal(applyMenuChange(MENU_IDS.timing, "on", r.settings), true);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { notify: { warning: false, limit: true }, timing: true });
		assert.equal(applyMenuChange(MENU_IDS.timing, "off", r.settings), true);
		assert.equal(createSettings(r.file).timing(), false);
		assert.equal(applyMenuChange("nope", "on", r.settings), undefined);
		assert.equal(applyMenuChange(MENU_IDS.limit, "maybe", r.settings), undefined);
		assert.deepEqual(createSettings(r.file).notify(), { warning: false, limit: true });
	} finally { r.done(); }
});

test("the stats entry opens one view of the cache stats and the timing summary; any key goes back; lines fit the width", () => {
	const r = rig();
	try {
		const items = menuItems(r.deps, truncate);
		let backs = 0;
		const stats = items.find((i) => i.id === MENU_IDS.stats)!.submenu!("view", () => backs++);
		const lines = stats.render(30);
		assert.ok(lines[0].includes("Claude relay stats: 0 turns"));
		assert.ok(lines.every((l) => l.length <= 30));
		stats.handleInput("x");
		assert.equal(backs, 1);
		assert.ok(stats.render(80).some((l) => l.includes("latency timing: off (/claude-relay timing on records it)")));
		r.settings.setTiming(true);
		const on = menuItems(r.deps, truncate).find((i) => i.id === MENU_IDS.stats)!.submenu!("view", () => {});
		assert.ok(on.render(80).some((l) => l.includes("latency timing: on, no timed requests yet")));
	} finally { r.done(); }
});

test("the stats view shows only what is wired: cache stats without a timing source have no latency line, timing without cache stats still gets the view", () => {
	const r = rig();
	try {
		r.settings.setTiming(true);
		const view = (deps: any) => menuItems(deps, truncate).find((i) => i.id === MENU_IDS.stats)?.submenu!("view", () => {}).render(80).map((l) => l.trim());
		const cacheOnly = view({ ...r.deps, timing: undefined })!;
		assert.ok(cacheOnly[0].startsWith("Claude relay stats: 0 turns"));
		assert.equal(cacheOnly.some((l) => l.startsWith("latency")), false);
		assert.deepEqual(view({ ...r.deps, stats: undefined }), ["latency timing: on, no timed requests yet", "", "(any key to go back)"]);
		assert.equal(view({ ...r.deps, stats: undefined, timing: undefined }), undefined);
	} finally { r.done(); }
});

test("openRelayMenu: shows a SettingsList; a change persists, Esc closes, input re-renders; a failed save warns", async () => {
	const r = rig();
	try {
		assert.equal(await openRelayMenu(r.ctx, r.deps), true);
		const list = FakeList.last;
		assert.equal(list.theme, "THEME");
		const c = r.component();
		assert.equal(c.render(40)[0], "<Claude relay settings>");
		list.onChange(MENU_IDS.timing, "on");
		assert.equal(r.settings.timing(), true);
		assert.equal(JSON.parse(readFileSync(r.file, "utf8")).timing, true);
		c.handleInput("x");
		assert.deepEqual(list.inputs, ["x"]);
		assert.equal(r.rendered(), 1);
		// the mouse reaches the list too (wheel scroll, click to select), and the list's answer goes back to the TUI
		const click = { type: "press", x: 2, y: 3 };
		assert.deepEqual(c.handleMouse?.(click), { handled: true });
		assert.deepEqual(list.mice, [click]);
		assert.equal(r.rendered(), 1, "the TUI redraws from the list's result; the menu requests no extra render per mouse event");
		list.onCancel();
		assert.equal(r.closed(), 1);
		assert.deepEqual(r.notes, []);
		// a save failure keeps the in-memory change and says so
		const failing = { ...r.deps, settings: { ...r.settings, setNotify: () => false } as any };
		await openRelayMenu(r.ctx, failing);
		FakeList.last.onChange(MENU_IDS.limit, "off");
		assert.deepEqual(r.notes, [["Could not save the setting; it applies until Pi restarts.", "warning"]]);
	} finally { r.done(); }
});

test("without a usable UI the menu is not opened (text fallback): no ctx, print/rpc mode, no custom(), hasUI false, loader failure", async () => {
	const r = rig();
	try {
		assert.equal(canOpenMenu(r.ctx), true);
		for (const ctx of [undefined, { ...r.ctx, mode: "print" }, { ...r.ctx, mode: "rpc" }, { ...r.ctx, hasUI: false }, { mode: "tui", hasUI: true, ui: { notify() {} } }]) {
			assert.equal(canOpenMenu(ctx as any), false);
			assert.equal(await openRelayMenu(ctx as any, r.deps), false);
		}
		assert.equal(await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => { throw new Error("no pi-tui"); } }), false);
		assert.equal(await openRelayMenu({ ...r.ctx, ui: { custom: async () => { throw new Error("tui"); } } }, r.deps), false);
	} finally { r.done(); }
});

test("a menu that fails to open says why in a warning instead of failing silently", async () => {
	const r = rig();
	try {
		assert.equal(await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => { throw new Error("Cannot find module '@earendil-works/pi-tui'"); } }), false);
		assert.deepEqual(r.notes, [["Claude relay settings menu unavailable (Cannot find module '@earendil-works/pi-tui'); showing text instead.", "warning"]]);
		r.notes.length = 0;
		// A UI without a usable custom() is the normal text path, not a failure: no warning.
		assert.equal(await openRelayMenu({ ...r.ctx, mode: "print" }, r.deps), false);
		assert.deepEqual(r.notes, []);
	} finally { r.done(); }
});

test("menu: 'Usage in status bar' is an on/off toggle, on by default, ahead of timing", () => {
	const r = rig();
	try {
		let items = menuItems(r.deps, truncate);
		const item = items.find((i) => i.id === MENU_IDS.usage)!;
		assert.deepEqual([item.label, item.currentValue, item.values], ["Usage in status bar", "on", ["on", "off"]]);
		assert.ok(items.findIndex((i) => i.id === MENU_IDS.usage) < items.findIndex((i) => i.id === MENU_IDS.timing));
		r.settings.setUsageStatus(false);
		items = menuItems(r.deps, truncate);
		assert.equal(items.find((i) => i.id === MENU_IDS.usage)!.currentValue, "off");
	} finally { r.done(); }
});

test("applyMenuChange toggles usage status and persists it; other keys are kept", () => {
	const r = rig();
	try {
		assert.equal(applyMenuChange(MENU_IDS.usage, "off", r.settings), true);
		assert.equal(r.settings.usageStatus(), false);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { status: { usage: false } });
		assert.equal(applyMenuChange(MENU_IDS.timing, "on", r.settings), true);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { status: { usage: false }, timing: true });
		assert.equal(applyMenuChange(MENU_IDS.usage, "on", r.settings), true);
		assert.equal(createSettings(r.file).usageStatus(), true);
		assert.equal(applyMenuChange(MENU_IDS.usage, "maybe", r.settings), undefined);
		assert.equal(createSettings(r.file).usageStatus(), true);
	} finally { r.done(); }
});

test("openRelayMenu: toggling usage status applies it at once (hook runs after the save, only for that item); a failed save still applies and warns", async () => {
	const r = rig();
	try {
		const seen: boolean[] = [];
		const deps = { ...r.deps, onUsageStatus: () => seen.push(r.settings.usageStatus()) };
		await openRelayMenu(r.ctx, deps);
		FakeList.last.onChange(MENU_IDS.timing, "on");
		assert.deepEqual(seen, []);
		FakeList.last.onChange(MENU_IDS.usage, "off");
		assert.deepEqual(seen, [false]);
		assert.equal(JSON.parse(readFileSync(r.file, "utf8")).status.usage, false);
		FakeList.last.onChange(MENU_IDS.usage, "on");
		assert.deepEqual(seen, [false, true]);
		assert.deepEqual(r.notes, []);
		// a hook that throws never breaks the menu
		await openRelayMenu(r.ctx, { ...r.deps, onUsageStatus: () => { throw new Error("ui"); } });
		assert.doesNotThrow(() => FakeList.last.onChange(MENU_IDS.usage, "off"));
		// failed save: reported, the hook still runs (the value applies in memory)
		const seen2: number[] = [];
		await openRelayMenu(r.ctx, { ...r.deps, settings: { ...r.settings, setUsageStatus: () => false } as any, onUsageStatus: () => seen2.push(1) });
		FakeList.last.onChange(MENU_IDS.usage, "off");
		assert.deepEqual(r.notes, [["Could not save the setting; it applies until Pi restarts.", "warning"]]);
		assert.deepEqual(seen2, [1]);
	} finally { r.done(); }
});

test("menu: 'Reset time in status bar' cycles always/near/never and 'Reset time format' full/compact, right after usage", () => {
	const r = rig();
	try {
		let items = menuItems(r.deps, truncate);
		const i = items.findIndex((x) => x.id === MENU_IDS.resetWhen);
		assert.deepEqual([items[i].label, items[i].currentValue, items[i].values], ["Reset time in status bar", "always", ["always", "near", "never"]]);
		assert.deepEqual([items[i + 1].id, items[i + 1].label, items[i + 1].currentValue, items[i + 1].values], [MENU_IDS.resetFormat, "Reset time format", "full", ["full", "compact"]]);
		assert.equal(items[i - 1].id, MENU_IDS.usage);
		r.settings.setResetWhen("never");
		r.settings.setResetFormat("compact");
		items = menuItems(r.deps, truncate);
		assert.deepEqual([items[i].currentValue, items[i + 1].currentValue], ["never", "compact"]);
	} finally { r.done(); }
});

test("applyMenuChange sets the reset when and format and persists them; values of another item are rejected", () => {
	const r = rig();
	try {
		assert.equal(applyMenuChange(MENU_IDS.resetWhen, "near", r.settings), true);
		assert.equal(applyMenuChange(MENU_IDS.resetFormat, "compact", r.settings), true);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { status: { resetWhen: "near", resetFormat: "compact" } });
		assert.equal(applyMenuChange(MENU_IDS.resetWhen, "compact", r.settings), undefined);
		assert.equal(applyMenuChange(MENU_IDS.resetFormat, "never", r.settings), undefined);
		assert.equal(applyMenuChange(MENU_IDS.usage, "near", r.settings), undefined);
		const t = createSettings(r.file);
		assert.deepEqual([t.resetWhen(), t.resetFormat(), t.usageStatus()], ["near", "compact", true]);
	} finally { r.done(); }
});

test("openRelayMenu: changing either reset setting repaints the footer at once", async () => {
	const r = rig();
	try {
		const seen: string[] = [];
		await openRelayMenu(r.ctx, { ...r.deps, onUsageStatus: () => seen.push(`${r.settings.resetWhen()},${r.settings.resetFormat()}`) });
		FakeList.last.onChange(MENU_IDS.resetWhen, "near");
		FakeList.last.onChange(MENU_IDS.resetFormat, "compact");
		assert.deepEqual(seen, ["near,full", "near,compact"]);
	} finally { r.done(); }
});

test("menu: 'Reset time shows' cycles countdown/clock, countdown by default, right after the reset format", () => {
	const r = rig();
	try {
		let items = menuItems(r.deps, truncate);
		const i = items.findIndex((x) => x.id === MENU_IDS.resetShow);
		assert.equal(MENU_IDS.resetShow, "status.resetShow");
		assert.deepEqual([items[i].label, items[i].currentValue, items[i].values], ["Reset time shows", "countdown", ["countdown", "clock"]]);
		assert.match(items[i].description ?? "", /countdown/);
		assert.match(items[i].description ?? "", /clock/);
		assert.equal(items[i - 1].id, MENU_IDS.resetFormat);
		assert.equal(items[i + 1].id, MENU_IDS.label);
		r.settings.setResetShow("clock");
		items = menuItems(r.deps, truncate);
		assert.equal(items[i].currentValue, "clock");
	} finally { r.done(); }
});

test("applyMenuChange sets reset show and persists it; other items' values are rejected, and the other reset items are unaffected", () => {
	const r = rig();
	try {
		assert.equal(applyMenuChange(MENU_IDS.resetShow, "clock", r.settings), true);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { status: { resetShow: "clock" } });
		assert.equal(applyMenuChange(MENU_IDS.resetShow, "full", r.settings), undefined);
		assert.equal(applyMenuChange(MENU_IDS.resetShow, "on", r.settings), undefined);
		assert.equal(applyMenuChange(MENU_IDS.resetFormat, "clock", r.settings), undefined);
		assert.equal(applyMenuChange(MENU_IDS.resetWhen, "clock", r.settings), undefined);
		assert.equal(createSettings(r.file).resetShow(), "clock");
		assert.equal(r.settings.resetShow(), "clock");
	} finally { r.done(); }
});

test("openRelayMenu: changing reset show repaints the footer at once, also when the save fails", async () => {
	const r = rig();
	try {
		const seen: string[] = [];
		await openRelayMenu(r.ctx, { ...r.deps, onUsageStatus: () => seen.push(r.settings.resetShow()) });
		FakeList.last.onChange(MENU_IDS.resetShow, "clock");
		FakeList.last.onChange(MENU_IDS.resetShow, "countdown");
		FakeList.last.onChange(MENU_IDS.resetShow, "bogus");
		assert.deepEqual(seen, ["clock", "countdown"]);
		assert.deepEqual(r.notes, []);
	} finally { r.done(); }
});

test("menu: 'Status bar label' cycles claude/relay/loop/asterisk/star/keycap, claude by default, after the reset format; changing it repaints", async () => {
	const r = rig();
	try {
		const items = menuItems(r.deps, truncate);
		const i = items.findIndex((x) => x.id === MENU_IDS.label);
		assert.deepEqual([items[i].label, items[i].currentValue, items[i].values], ["Status bar label", "claude", ["claude", "relay", "loop", "asterisk", "star", "keycap"]]);
		assert.equal(items[i - 1].id, MENU_IDS.resetShow);
		assert.equal(applyMenuChange(MENU_IDS.label, "icon", r.settings), undefined);
		const seen: string[] = [];
		await openRelayMenu(r.ctx, { ...r.deps, onUsageStatus: () => seen.push(r.settings.statusLabel()) });
		FakeList.last.onChange(MENU_IDS.label, "relay");
		FakeList.last.onChange(MENU_IDS.label, "star");
		assert.deepEqual(seen, ["relay", "star"]);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { status: { label: "star" } });
	} finally { r.done(); }
});

test("menu: a 'Hooks' item (after the keepalive, before stats) shows how many hooks are configured; it exists only when the editor is wired", () => {
	const r = rig();
	try {
		assert.equal(menuItems(r.deps, truncate).some((i) => i.id === MENU_IDS.hooks), false);
		const deps = { ...r.deps, editHooks: async () => {} };
		let items = menuItems(deps, truncate);
		const ids = items.map((i) => i.id);
		const item = items.find((i) => i.id === MENU_IDS.hooks)!;
		assert.deepEqual([item.label, item.currentValue, item.values], ["Hooks", "none", undefined]);
		assert.ok(item.description!.includes("Enter to edit"));
		assert.deepEqual(ids.slice(-3), [MENU_IDS.keepalive, MENU_IDS.hooks, MENU_IDS.stats]);
		r.settings.setHooks([{ run: "/a" }, { window: "7d", run: "/b" }]);
		items = menuItems(deps, truncate);
		assert.equal(items.find((i) => i.id === MENU_IDS.hooks)!.currentValue, "2 configured");
	} finally { r.done(); }
});

test("openRelayMenu: Enter on 'Hooks' closes the menu first, then opens the hooks editor (dialogs cannot run inside the menu); other items never do", async () => {
	const r = rig();
	try {
		const order: string[] = [];
		let component: any;
		const ui = {
			notify: (m: string, t?: string) => r.notes.push([m, t]),
			custom: (factory: any) => new Promise((resolve) => { component = factory({ requestRender() {} }, {}, {}, () => { order.push("menu closed"); resolve(undefined); }); }),
		};
		const deps = { ...r.deps, editHooks: async () => { order.push("editor"); } };
		const tick = () => new Promise((resolve) => setImmediate(resolve));
		const opened = openRelayMenu({ mode: "tui", hasUI: true, ui }, deps);
		await tick();
		FakeList.last.onChange(MENU_IDS.timing, "on");
		assert.deepEqual(order, []);
		const item = FakeList.last.items.find((i) => i.id === MENU_IDS.hooks)!;
		const sub = item.submenu!("none", () => {});
		assert.equal(typeof sub.render, "function");
		assert.deepEqual(sub.render(20), []);
		assert.equal(await opened, true);
		assert.deepEqual(order, ["menu closed", "editor"]);
		// Esc on the menu does not open the editor
		order.length = 0;
		const esc = openRelayMenu({ mode: "tui", hasUI: true, ui }, deps);
		await tick();
		FakeList.last.onCancel();
		assert.equal(await esc, true);
		assert.deepEqual(order, ["menu closed"]);
		// an editor that throws never breaks the menu
		const bad = openRelayMenu({ mode: "tui", hasUI: true, ui }, { ...deps, editHooks: async () => { throw new Error("x"); } });
		await tick();
		FakeList.last.items.find((i) => i.id === MENU_IDS.hooks)!.submenu!("none", () => {});
		assert.equal(await bad, true);
		assert.ok(component);
	} finally { r.done(); }
});

// --- shortcut items (shortcuts.refresh / shortcuts.status) ---
/** A fake pi-tui key parser: the "data" a test sends is already the key id; a "REL:" prefix marks a key-release event. */
const keys = { parseKey: (d: string) => (d === "?" ? undefined : d.replace(/^REL:/, "")), isKeyRelease: (d: string) => d.startsWith("REL:") };
const shortcutItem = (r: ReturnType<typeof rig>, id: string, withKeys: Partial<typeof keys> | undefined = keys) => menuItems({ ...r.deps, notify: (m: string, t?: string) => r.notes.push([m, t]) }, truncate, undefined, withKeys).find((i) => i.id === id)!;
const open = (r: ReturnType<typeof rig>, id: string, withKeys: Partial<typeof keys> | undefined = keys) => {
	const item = shortcutItem(r, id, withKeys);
	const dones: (string | undefined)[] = [];
	const view = item.submenu!(item.currentValue, (v) => dones.push(v));
	return { view, dones, text: (w = 120) => view.render(w).join("\n") };
};

test("menu: 'Refresh shortcut' and 'Status bar shortcut' come after the label and before timing, showing the key or none; the other items keep their order", () => {
	const r = rig();
	try {
		let items = menuItems(r.deps, truncate);
		assert.equal(MENU_IDS.refreshShortcut, "shortcuts.refresh");
		assert.equal(MENU_IDS.statusShortcut, "shortcuts.status");
		assert.deepEqual(items.map((i) => i.id), [MENU_IDS.warning, MENU_IDS.limit, MENU_IDS.usage, MENU_IDS.resetWhen, MENU_IDS.resetFormat, MENU_IDS.resetShow, MENU_IDS.label, MENU_IDS.refreshShortcut, MENU_IDS.statusShortcut, MENU_IDS.timing, MENU_IDS.keepalive, MENU_IDS.stats]);
		const [a, b] = [MENU_IDS.refreshShortcut, MENU_IDS.statusShortcut].map((id) => items.find((i) => i.id === id)!);
		assert.deepEqual([a.label, a.currentValue, a.values, typeof a.submenu], ["Refresh shortcut", "none", undefined, "function"]);
		assert.deepEqual([b.label, b.currentValue, b.values, typeof b.submenu], ["Status bar shortcut", "none", undefined, "function"]);
		assert.match(a.description ?? "", /\/reload/);
		r.settings.setShortcut("refresh", "ctrl+r");
		r.settings.setShortcut("status", "f6");
		items = menuItems(r.deps, truncate);
		assert.deepEqual(items.filter((i) => i.id.startsWith("shortcuts.")).map((i) => i.currentValue), ["ctrl+r", "f6"]);
	} finally { r.done(); }
});

test("shortcut screen asks for the key combination and how to cancel or clear; lines fit the width", () => {
	const r = rig();
	try {
		const refresh = open(r, MENU_IDS.refreshShortcut);
		assert.ok(refresh.text().includes("Press the key combination for refresh (Esc cancels, Backspace or Delete clears)"));
		assert.ok(open(r, MENU_IDS.statusShortcut).text().includes("Press the key combination for status bar (Esc cancels, Backspace or Delete clears)"));
		assert.ok(refresh.view.render(20).every((l) => l.length <= 20));
	} finally { r.done(); }
});

test("a valid key is saved through Settings, the screen closes with that key and a notice says to /reload; the other action is untouched", () => {
	const r = rig();
	try {
		r.settings.setShortcut("status", "f6");
		const s = open(r, MENU_IDS.refreshShortcut);
		s.view.handleInput("ctrl+r");
		assert.deepEqual(s.dones, ["ctrl+r"]);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { shortcuts: { status: "f6", refresh: "ctrl+r" } });
		assert.deepEqual(r.notes, [["Claude relay refresh shortcut: ctrl+r. Run /reload to apply it.", "info"]]);
		const t = open(r, MENU_IDS.statusShortcut);
		t.view.handleInput("alt+shift+x");
		assert.deepEqual(t.dones, ["shift+alt+x"], "the canonical form of the pressed combination");
		assert.deepEqual(createSettings(r.file).shortcuts(), { refresh: "ctrl+r", status: "shift+alt+x" });
		assert.deepEqual(r.notes.at(-1), ["Claude relay status bar shortcut: shift+alt+x. Run /reload to apply it.", "info"]);
	} finally { r.done(); }
});

test("key-release events are ignored; Escape cancels without a change or a notice", () => {
	const r = rig();
	try {
		r.settings.setShortcut("refresh", "ctrl+r");
		const before = readFileSync(r.file, "utf8");
		const s = open(r, MENU_IDS.refreshShortcut);
		s.view.handleInput("REL:ctrl+x");
		s.view.handleInput("REL:escape");
		assert.deepEqual(s.dones, []);
		s.view.handleInput("escape");
		assert.deepEqual(s.dones, [undefined]);
		assert.equal(s.dones.length, 1);
		assert.equal(readFileSync(r.file, "utf8"), before);
		assert.deepEqual(r.notes, []);
	} finally { r.done(); }
});

test("Backspace or Delete clears the shortcut (removes the key) and says so; clearing an unassigned one changes nothing", () => {
	const r = rig();
	try {
		r.settings.setShortcut("refresh", "ctrl+r");
		r.settings.setShortcut("status", "f6");
		const s = open(r, MENU_IDS.refreshShortcut);
		s.view.handleInput("backspace");
		assert.deepEqual(s.dones, ["none"]);
		assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")), { shortcuts: { status: "f6" } });
		assert.deepEqual(r.notes, [["Claude relay refresh shortcut: none. Run /reload to apply it.", "info"]]);
		const t = open(r, MENU_IDS.statusShortcut);
		t.view.handleInput("delete");
		assert.deepEqual(t.dones, ["none"]);
		assert.deepEqual(createSettings(r.file).shortcuts(), {});
		r.notes.length = 0;
		const before = readFileSync(r.file, "utf8");
		const u = open(r, MENU_IDS.refreshShortcut);
		u.view.handleInput("backspace");
		assert.deepEqual(u.dones, [undefined], "nothing to clear: unchanged");
		assert.equal(readFileSync(r.file, "utf8"), before);
		assert.deepEqual(r.notes, []);
	} finally { r.done(); }
});

test("an invalid key shows the reason on the screen, saves nothing and waits for another key; a later valid key is saved", () => {
	const r = rig();
	try {
		const s = open(r, MENU_IDS.refreshShortcut);
		s.view.handleInput("r");
		assert.ok(s.text().includes("needs ctrl, alt or super"), s.text());
		s.view.handleInput("shift+r");
		s.view.handleInput("?");
		assert.ok(s.text().includes("not recognized"), s.text());
		assert.deepEqual(s.dones, []);
		assert.equal(existsSync(r.file), false);
		assert.deepEqual(r.notes, []);
		assert.ok(s.text().includes("Press the key combination"), "the prompt stays");
		s.view.handleInput("f5");
		assert.deepEqual(s.dones, ["f5"]);
		assert.deepEqual(createSettings(r.file).shortcuts(), { refresh: "f5" });
	} finally { r.done(); }
});

test("a key already used by the other action is refused with a message and changes nothing", () => {
	const r = rig();
	try {
		r.settings.setShortcut("status", "ctrl+s");
		const before = readFileSync(r.file, "utf8");
		const s = open(r, MENU_IDS.refreshShortcut);
		s.view.handleInput("CTRL+S");
		assert.ok(s.text().includes("already used by the status bar shortcut"), s.text());
		assert.deepEqual(s.dones, []);
		assert.equal(readFileSync(r.file, "utf8"), before);
		assert.deepEqual(r.notes, []);
		const t = open(r, MENU_IDS.statusShortcut);
		t.view.handleInput("ctrl+s");
		assert.deepEqual(t.dones, [undefined], "re-pressing the key already assigned to this action is no change");
		assert.equal(readFileSync(r.file, "utf8"), before);
	} finally { r.done(); }
});

test("a failed save warns instead of promising a /reload", () => {
	const r = rig();
	try {
		const settings = { ...r.settings, setShortcut: () => false } as any;
		const item = menuItems({ ...r.deps, settings, notify: (m: string, t?: string) => r.notes.push([m, t]) }, truncate, undefined, keys).find((i) => i.id === MENU_IDS.refreshShortcut)!;
		const dones: any[] = [];
		item.submenu!("none", (v) => dones.push(v)).handleInput("ctrl+r");
		assert.deepEqual(r.notes, [["Could not save the shortcut; it will not apply after /reload.", "warning"]]);
		assert.deepEqual(dones, ["ctrl+r"]);
	} finally { r.done(); }
});

test("without parseKey the screen says it cannot capture keys and any key goes back; a throwing notifier never breaks the screen", () => {
	const r = rig();
	try {
		const s = open(r, MENU_IDS.refreshShortcut, {});
		assert.ok(s.text().includes("cannot capture keys"), s.text());
		s.view.handleInput("ctrl+r");
		assert.deepEqual(s.dones, [undefined]);
		assert.equal(existsSync(r.file), false);
		const item = menuItems({ ...r.deps, notify: () => { throw new Error("ui"); } }, truncate, undefined, keys).find((i) => i.id === MENU_IDS.refreshShortcut)!;
		const dones: any[] = [];
		assert.doesNotThrow(() => item.submenu!("none", (v) => dones.push(v)).handleInput("ctrl+r"));
		assert.deepEqual(dones, ["ctrl+r"]);
	} finally { r.done(); }
});

test("openRelayMenu wires the shortcut screens to pi-tui's key parser and the UI notifier; the list's own onChange does not save a shortcut again", async () => {
	const r = rig();
	try {
		await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => ({ ...lib, ...keys }) });
		const item = FakeList.last.items.find((i) => i.id === MENU_IDS.refreshShortcut)!;
		const dones: any[] = [];
		item.submenu!("none", (v) => dones.push(v)).handleInput("alt+r");
		assert.deepEqual(dones, ["alt+r"]);
		assert.deepEqual(createSettings(r.file).shortcuts(), { refresh: "alt+r" });
		assert.deepEqual(r.notes, [["Claude relay refresh shortcut: alt+r. Run /reload to apply it.", "info"]]);
		FakeList.last.onChange(MENU_IDS.refreshShortcut, "alt+r");
		assert.deepEqual(r.notes.length, 1, "no second notice or save");
		assert.deepEqual(createSettings(r.file).shortcuts(), { refresh: "alt+r" });
	} finally { r.done(); }
});

// Menu standard (S6): ↑↓ move · Space previews without saving · Enter saves · "(Enter to save)" · moving or Esc discards.
const DOWN = "\x1b[B", UP = "\x1b[A", ENTER = "\r", ESC = "\x1b";
const rowOf = (c: any, label: string): string => c.render(80).find((l: string) => l.includes(`${label}:`));

test("standard: Space on an on/off item previews it with '(Enter to save)': nothing is saved, no footer repaint, no warning", async () => {
	const r = rig();
	try {
		const repaints: number[] = [];
		await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => piLib, onUsageStatus: () => repaints.push(1) });
		const c = r.component();
		c.handleInput(DOWN); c.handleInput(DOWN); // Usage in status bar (on by default)
		c.handleInput(" ");
		assert.equal(rowOf(c, "Usage in status bar"), "> Usage in status bar: off (Enter to save)");
		assert.equal(r.settings.usageStatus(), true);
		assert.equal(existsSync(r.file), false, "the settings file is not written by a preview");
		assert.deepEqual(repaints, []);
		assert.deepEqual(r.notes, []);
		assert.equal(r.closed(), 0);
	} finally { r.done(); }
});

test("standard: Enter saves the value shown, repaints the footer for a footer item, and a second Enter does nothing", async () => {
	const r = rig();
	try {
		const repaints: boolean[] = [];
		await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => piLib, onUsageStatus: () => repaints.push(r.settings.usageStatus()) });
		const c = r.component();
		c.handleInput(DOWN); c.handleInput(DOWN);
		c.handleInput(" "); c.handleInput(ENTER);
		assert.equal(JSON.parse(readFileSync(r.file, "utf8")).status.usage, false);
		assert.deepEqual(repaints, [false]);
		assert.equal(rowOf(c, "Usage in status bar"), "> Usage in status bar: off");
		c.handleInput(ENTER);
		c.handleInput(ENTER);
		assert.deepEqual(repaints, [false]);
		assert.equal(r.settings.usageStatus(), false, "Enter with nothing pending does not cycle");
		assert.equal(rowOf(c, "Usage in status bar"), "> Usage in status bar: off");
		// a non-footer item saves without a repaint
		c.handleInput(UP); c.handleInput(UP);
		c.handleInput(" "); c.handleInput(ENTER);
		assert.equal(r.settings.notify().warning, false);
		assert.deepEqual(repaints, [false]);
		assert.deepEqual(r.notes, []);
	} finally { r.done(); }
});

test("standard: a failed save on Enter warns as before and keeps the value shown", async () => {
	const r = rig();
	try {
		await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => piLib, settings: { ...r.settings, setNotify: () => false } as any });
		const c = r.component();
		c.handleInput(" ");
		assert.deepEqual(r.notes, []);
		c.handleInput(ENTER);
		assert.deepEqual(r.notes, [["Could not save the setting; it applies until Pi restarts.", "warning"]]);
		assert.equal(rowOf(c, "Usage warning pop-up"), "> Usage warning pop-up: off");
	} finally { r.done(); }
});

test("standard: moving to another item or Esc discards a preview and shows the saved value; one Esc closes the menu", async () => {
	const r = rig();
	try {
		await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => piLib });
		const c = r.component();
		c.handleInput(" ");
		c.handleInput(DOWN);
		assert.equal(rowOf(c, "Usage warning pop-up"), "  Usage warning pop-up: on");
		c.handleInput(UP); c.handleInput(" ");
		assert.equal(rowOf(c, "Usage warning pop-up"), "> Usage warning pop-up: off (Enter to save)");
		c.handleInput(ESC);
		assert.equal(r.closed(), 1);
		assert.equal(rowOf(c, "Usage warning pop-up"), "> Usage warning pop-up: on");
		assert.equal(existsSync(r.file), false);
		assert.equal(r.settings.notify().warning, true);
	} finally { r.done(); }
});

test("standard: Enter still opens a submenu item (Stats, a shortcut screen); Space does nothing there; the screen's own save goes through", async () => {
	const r = rig();
	try {
		await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => piLib });
		const c = r.component();
		c.handleInput(UP); // wraps to the last item: Stats
		c.handleInput(" ");
		assert.equal(c.render(80).some((l: string) => l.includes("Claude relay stats")), false, "Space does not open it");
		c.handleInput(ENTER);
		assert.ok(c.render(80).some((l: string) => l.includes("Claude relay stats")));
		c.handleInput("x"); // any key goes back
		assert.ok(rowOf(c, "Stats"));
		assert.equal(r.closed(), 0);
	} finally { r.done(); }
});

test("standard: the menu's hint line says Space changes and Enter saves", async () => {
	const r = rig();
	try {
		await openRelayMenu(r.ctx, { ...r.deps, loadLib: async () => piLib });
		const lines = r.component().render(80);
		assert.equal(lines.some((l: string) => l.includes("to change")), false);
		assert.ok(lines.some((l: string) => l.includes("space change") && l.includes("enter save")));
	} finally { r.done(); }
});
