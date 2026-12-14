import { test } from "node:test";
import assert from "node:assert/strict";
import { createStandardMenu, PENDING_MARK, STANDARD_HINT, type StandardItem, type StandardList } from "../src/menu-standard.ts";

const UP = "\x1b[A", DOWN = "\x1b[B", ESC = "\x1b", ENTER = "\r";

/** Mimics pi-tui's SettingsList: Enter and Space both activate (a values item cycles and reports at once, a submenu item opens), up/down wrap, Esc cancels. */
class FakeSettingsList implements StandardList {
	capturesViewportInput = true;
	idx = 0;
	get selectedIndex(): unknown { return this.idx; }
	sub: any = null; subIndex = 0;
	items: StandardItem[]; onChange: (id: string, v: string) => void; onCancel: () => void;
	constructor(items: StandardItem[], _maxVisible: number, _theme: unknown, onChange: (id: string, v: string) => void, onCancel: () => void) { this.items = items; this.onChange = onChange; this.onCancel = onCancel; }
	render() {
		if (this.sub) return this.sub.render(40);
		return [...this.items.map((i, n) => `${n === this.idx ? ">" : " "} ${i.label}  ${i.currentValue}`), "", "  enter/space to change · escape to cancel"];
	}
	invalidate() {}
	handleInput(d: string) {
		if (this.sub) { this.sub.handleInput(d); return; }
		if (d === UP) this.idx = (this.idx + this.items.length - 1) % this.items.length;
		else if (d === DOWN) this.idx = (this.idx + 1) % this.items.length;
		else if (d === ENTER || d === " ") this.activate();
		else if (d === ESC) this.onCancel();
	}
	handleMouse(e: any) { if (e.type === "click") { this.idx = e.row; this.activate(); } return { handled: true }; }
	activate() {
		const item = this.items[this.idx];
		if (item.submenu) {
			this.subIndex = this.idx;
			this.sub = item.submenu(item.currentValue, (v) => { if (v !== undefined) { item.currentValue = v; this.onChange(item.id, v); } this.sub = null; this.idx = this.subIndex; });
		} else if (item.values?.length) {
			const next = item.values[(item.values.indexOf(item.currentValue) + 1) % item.values.length];
			item.currentValue = next;
			this.onChange(item.id, next);
		}
	}
}

function rig(opts: { stock?: boolean; hint?: boolean; index?: unknown } = {}) {
	const saves: [string, string][] = [];
	let cancels = 0;
	const subLog: string[] = [];
	const items: StandardItem[] = [
		{ id: "a", label: "A", currentValue: "on", values: ["on", "off"] },
		{ id: "b", label: "B", currentValue: "x", values: ["x", "y", "z"] },
		{ id: "s", label: "Sub", currentValue: "none", submenu: (_c, done) => ({ render: () => ["SUB"], invalidate() {}, handleInput(d: string) { subLog.push(d); if (d === "k") done("chosen"); } }) },
	];
	let list!: FakeSettingsList;
	const menu = createStandardMenu({
		items,
		createList: (v, onChange, onCancel) => { list = new FakeSettingsList(v, 10, "T", onChange, onCancel); if (opts.stock) Object.defineProperty(list, "selectedIndex", { get: () => undefined }); if ("index" in opts) Object.defineProperty(list, "selectedIndex", { get: () => opts.index }); return list; },
		onSave: (id, value) => saves.push([id, value]),
		onCancel: () => cancels++,
		hint: opts.hint ? (t) => `[${t}]` : undefined,
	});
	return { menu, items, saves, subLog, cancels: () => cancels, list: () => list };
}
const row = (menu: { render(w: number): string[] }, label: string) => menu.render(40).find((l) => l.includes(` ${label} `))!;

test("Space previews the next value with the mark and saves nothing; items passed in are not mutated", () => {
	const r = rig();
	r.menu.handleInput(" ");
	assert.deepEqual(r.saves, []);
	assert.ok(row(r.menu, "A").endsWith(`off${PENDING_MARK}`), row(r.menu, "A"));
	assert.deepEqual(r.menu.pending(), { a: "off" });
	assert.equal(r.items[0].currentValue, "on");
	// the stored value stays plain, so the next Space cycles on to the following value
	r.menu.handleInput(" ");
	assert.equal(row(r.menu, "A").includes("(Enter"), false, "back on the saved value: nothing pending");
	assert.deepEqual(r.menu.pending(), {});
	assert.deepEqual(r.saves, []);
});

test("Space cycles a three-value item through the values, marking all but the saved one", () => {
	const r = rig();
	r.menu.handleInput(DOWN);
	r.menu.handleInput(" ");
	assert.ok(row(r.menu, "B").endsWith(`y${PENDING_MARK}`));
	r.menu.handleInput(" ");
	assert.ok(row(r.menu, "B").endsWith(`z${PENDING_MARK}`));
	r.menu.handleInput(" ");
	assert.equal(row(r.menu, "B").trimEnd().endsWith("x"), true);
	assert.deepEqual(r.saves, []);
});

test("Enter saves the value shown once, clears the mark; a second Enter with nothing pending does nothing and never cycles", () => {
	const r = rig();
	r.menu.handleInput(" ");
	r.menu.handleInput(ENTER);
	assert.deepEqual(r.saves, [["a", "off"]]);
	assert.equal(row(r.menu, "A").trimEnd().endsWith("off"), true);
	r.menu.handleInput(ENTER);
	r.menu.handleInput(ENTER);
	assert.deepEqual(r.saves, [["a", "off"]]);
	assert.equal(row(r.menu, "A").trimEnd().endsWith("off"), true);
	// the saved value is the new baseline: previewing back to the old one is pending again
	r.menu.handleInput(" ");
	assert.ok(row(r.menu, "A").endsWith(`on${PENDING_MARK}`));
	r.menu.handleInput(UP);
	assert.equal(row(r.menu, "A").trimEnd().endsWith("off"), true, "discard restores the last saved value");
});

test("Enter alone on a fresh values item does nothing", () => {
	const r = rig();
	r.menu.handleInput(ENTER);
	assert.deepEqual(r.saves, []);
	assert.equal(row(r.menu, "A").trimEnd().endsWith("on"), true);
});

test("moving to another item (up, down) discards the pending value and shows the saved one", () => {
	for (const key of [UP, DOWN]) {
		const r = rig();
		r.menu.handleInput(" ");
		r.menu.handleInput(key);
		assert.deepEqual(r.menu.pending(), {});
		assert.equal(row(r.menu, "A").trimEnd().endsWith("on"), true);
		r.menu.handleInput(key === UP ? DOWN : UP);
		assert.equal(row(r.menu, "A").trimEnd().endsWith("on"), true);
		assert.deepEqual(r.saves, []);
	}
});

test("a mouse click that selects another item discards the pending value; a click on a values item previews it", () => {
	const r = rig();
	r.menu.handleInput(" ");
	r.menu.handleMouse({ type: "click", row: 1 });
	assert.equal(row(r.menu, "A").trimEnd().endsWith("on"), true);
	assert.ok(row(r.menu, "B").endsWith(`y${PENDING_MARK}`));
	assert.deepEqual(r.saves, []);
});

test("Esc discards the pending value and closes through onCancel once", () => {
	const r = rig();
	r.menu.handleInput(" ");
	r.menu.handleInput(ESC);
	assert.equal(r.cancels(), 1);
	assert.deepEqual(r.menu.pending(), {});
	assert.equal(row(r.menu, "A").trimEnd().endsWith("on"), true);
	assert.deepEqual(r.saves, []);
});

test("Enter opens a submenu item; Space on it does nothing; keys inside the submenu (Space, Enter) go to it; its done(value) saves", () => {
	const r = rig();
	r.menu.handleInput(DOWN); r.menu.handleInput(DOWN);
	r.menu.handleInput(" ");
	assert.ok(row(r.menu, "Sub"), "still the list");
	assert.deepEqual(r.subLog, []);
	assert.equal(r.menu.render(40).includes("SUB"), false);
	r.menu.handleInput(ENTER);
	assert.deepEqual(r.menu.render(40), ["SUB"]);
	r.menu.handleInput(" "); r.menu.handleInput(ENTER);
	assert.deepEqual(r.subLog, [" ", ENTER]);
	assert.deepEqual(r.saves, []);
	r.menu.handleInput("k");
	assert.deepEqual(r.saves, [["s", "chosen"]]);
	assert.equal(r.menu.render(40).includes("SUB"), false, "the list is back");
	assert.deepEqual(r.menu.pending(), {});
	// back on the list, Space previews again
	r.menu.handleInput(UP);
	r.menu.handleInput(" ");
	assert.ok(row(r.menu, "B").endsWith(`y${PENDING_MARK}`));
});

test("other keys go to the list unchanged", () => {
	const r = rig();
	const seen: string[] = [];
	const orig = r.list().handleInput.bind(r.list());
	r.list().handleInput = (d: string) => { seen.push(d); orig(d); };
	r.menu.handleInput("x");
	assert.deepEqual(seen, ["x"]);
});

test("the hint line that says Enter changes is replaced when a hint is given, and kept otherwise", () => {
	const hinted = rig({ hint: true });
	const lines = hinted.menu.render(60);
	assert.equal(lines.at(-1), `[${STANDARD_HINT}]`);
	assert.equal(lines.some((l) => l.includes("to change")), false);
	assert.equal(rig().menu.render(60).at(-1), "  enter/space to change · escape to cancel");
});

test("custom key helpers decide what Enter and Space are", () => {
	const saves: string[] = [];
	let list!: FakeSettingsList;
	const menu = createStandardMenu({
		items: [{ id: "a", label: "A", currentValue: "on", values: ["on", "off"] }],
		createList: (v, c, x) => (list = new FakeSettingsList(v, 5, "T", c, x)),
		onSave: (id, v) => saves.push(`${id}=${v}`), onCancel() {},
		isEnter: (d) => d === "E", isSpace: (d) => d === "S",
	});
	menu.handleInput("\r");
	assert.deepEqual(saves, [], "a raw \\r is not Enter for this helper; it reaches the list, whose cycle is only a preview");
	assert.deepEqual(menu.pending(), { a: "off" });
	menu.handleInput("S");
	assert.deepEqual(menu.pending(), {}, "S is Space: on again, the saved value");
	menu.handleInput("S");
	menu.handleInput("E");
	assert.deepEqual(saves, ["a=off"]);
});

test("a list without a readable selection runs stock: every change is saved at once, nothing is previewed or swallowed", () => {
	const r = rig({ stock: true });
	r.menu.handleInput(" ");
	assert.deepEqual(r.saves, [["a", "off"]]);
	r.menu.handleInput(ENTER);
	assert.deepEqual(r.saves, [["a", "off"], ["a", "on"]]);
	assert.equal(row(r.menu, "A").includes("(Enter"), false);
	assert.deepEqual(r.menu.pending(), {});
});

test("the viewport-input flag of the list is exposed", () => {
	assert.equal(rig().menu.capturesViewportInput, true);
});

test("a selection that is not a valid index (non-integer, negative, past the end) runs stock too: Space and Enter are never swallowed", () => {
	for (const index of [0.5, -1, 99, Number.NaN]) {
		const r = rig({ index });
		r.menu.handleInput(" ");
		assert.deepEqual(r.saves, [["a", "off"]], String(index));
		assert.deepEqual(r.menu.pending(), {}, String(index));
	}
});
