import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canEditHooks, editHooks, HOOK_EVENTS } from "../src/hooks-editor.ts";
import { createHooks } from "../src/hooks.ts";
import { createSettings } from "../src/settings.ts";

// 2027-01-15 08:24 local: a 5h sample reset is 13:24 (+5h), a 7d one is +168h.
const NOW = new Date(2027, 0, 15, 8, 24, 0).getTime();

/** One scripted answer per dialog: `{ pick }` chooses the option matching it, `{ text }` answers the editor, `null` cancels. */
type Step = { pick: RegExp } | { text: string } | null;

function rig(initial?: unknown, steps: Step[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "relay-hooks-editor-"));
	const file = join(dir, "s.json");
	if (initial !== undefined) writeFileSync(file, typeof initial === "string" ? initial : JSON.stringify(initial));
	const settings = createSettings(file);
	const hooks = createHooks({ hooks: () => settings.hooks(), send: () => {}, now: () => NOW });
	const notes: [string, string | undefined][] = [];
	const calls: { kind: "select" | "editor"; title: string; options?: string[]; prefill?: string }[] = [];
	const queue = [...steps];
	const next = (kind: string): Step => { if (!queue.length) throw new Error(`unexpected ${kind} dialog`); return queue.shift()!; };
	const ui = {
		notify: (m: string, t?: string) => { notes.push([m, t]); },
		select: async (title: string, options: string[]) => {
			calls.push({ kind: "select", title, options });
			const s = next("select");
			if (!s) return undefined;
			if (!("pick" in s)) throw new Error("select answered with text");
			const hit = options.find((o) => s.pick.test(o));
			if (hit === undefined) throw new Error(`no option matches ${s.pick} in ${JSON.stringify(options)}`);
			return hit;
		},
		editor: async (title: string, prefill?: string) => {
			calls.push({ kind: "editor", title, prefill });
			const s = next("editor");
			if (!s) return undefined;
			if (!("text" in s)) throw new Error("editor answered with a pick");
			return s.text;
		},
	};
	const run = () => editHooks({ ui }, { settings, preview: (h) => hooks.preview(h), file });
	const onDisk = () => JSON.parse(readFileSync(file, "utf8"));
	return { dir, file, settings, notes, calls, ui, run, onDisk, left: () => queue.length, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const EVENT: Step = { pick: /^quotaLimit/ };
const ADD: Step = { pick: /^\+ Add hook/ };

test("the event table has quotaLimit with the variables a hook can use", () => {
	assert.deepEqual(HOOK_EVENTS.map((ev) => ev.name), ["quotaLimit"]);
	assert.deepEqual(HOOK_EVENTS[0].variables.map((v) => v.name), ["{resetTime}", "{resetIn}", "{window}", "{resetIso}"]);
});

test("add a hook: event hint, prefilled line with the variables in the title, window after the line; saved, live, and the dry run is shown", async () => {
	const r = rig({ timing: true, hooks: { other: 1 } }, [EVENT, ADD, { text: "  /mox {resetTime} sigue  " }, { pick: /^5h/ }]);
	try {
		await r.run();
		assert.equal(r.left(), 0);
		const [event, hook, line, win] = r.calls;
		assert.deepEqual(event.options, ["quotaLimit: {resetTime} {resetIn} {window} {resetIso}"]);
		assert.deepEqual(hook.options, ["+ Add hook"]);
		assert.equal(line.kind, "editor");
		assert.equal(line.prefill, "/mox {resetIn} ");
		for (const part of ["{resetTime} = 14:00", "{resetIn} = +2h6m", "{window} = 5h", "{resetIso} = ", "must start with /"]) assert.ok(line.title.includes(part), `title mentions ${part}: ${line.title}`);
		assert.deepEqual(win.options, ["both (5h and 7d)", "5h", "7d"]);
		assert.deepEqual(r.settings.hooks(), { quotaLimit: [{ window: "5h", run: "/mox {resetTime} sigue" }], ignored: 0 });
		assert.deepEqual(r.onDisk(), { timing: true, hooks: { other: 1, quotaLimit: [{ window: "5h", run: "/mox {resetTime} sigue" }] } });
		assert.deepEqual(r.notes, [["Claude relay hook saved. Dry run (nothing is run): quotaLimit (5h): /mox 13:24 sigue", "info"]]);
	} finally { r.done(); }
});

test("add a hook for both windows saves no window key; existing hooks are listed as window and line", async () => {
	const r = rig({ hooks: { quotaLimit: [{ window: "7d", run: "/mox {resetIn} semana" }] } }, [EVENT, ADD, { text: "/mox {resetIn} ya" }, { pick: /^both/ }]);
	try {
		await r.run();
		assert.deepEqual(r.calls[1].options, ["1. 7d · /mox {resetIn} semana", "+ Add hook"]);
		assert.deepEqual(r.onDisk().hooks.quotaLimit, [{ window: "7d", run: "/mox {resetIn} semana" }, { run: "/mox {resetIn} ya" }]);
		assert.equal(r.notes[0][0], "Claude relay hook saved. Dry run (nothing is run): quotaLimit (5h): /mox +5h ya\nquotaLimit (7d): /mox +168h ya");
	} finally { r.done(); }
});

test("edit line: the editor is prefilled with the current line, the window is kept", async () => {
	const r = rig({ keepalive: { enabled: true }, hooks: { quotaLimit: [{ run: "/a" }, { window: "7d", run: "/mox {resetIn} semana" }] } }, [EVENT, { pick: /^2\. 7d/ }, { pick: /^Edit line/ }, { text: "/mox {resetTime} semana nueva" }]);
	try {
		await r.run();
		assert.equal(r.left(), 0);
		assert.deepEqual(r.calls[2].options, ["Edit line", "Change window", "Delete hook"]);
		assert.equal(r.calls[3].prefill, "/mox {resetIn} semana");
		assert.deepEqual(r.onDisk(), { keepalive: { enabled: true }, hooks: { quotaLimit: [{ run: "/a" }, { window: "7d", run: "/mox {resetTime} semana nueva" }] } });
		assert.match(r.notes[0][0], /^Claude relay hook saved\. Dry run \(nothing is run\): quotaLimit \(7d\): \/mox \d\d:\d\d semana nueva$/);
	} finally { r.done(); }
});

test("change window: keeps the line; both removes the window key", async () => {
	const r = rig({ hooks: { quotaLimit: [{ window: "5h", run: "/mox {resetIn} x" }] } }, [EVENT, { pick: /^1\./ }, { pick: /^Change window/ }, { pick: /^7d/ }, EVENT, { pick: /^1\./ }, { pick: /^Change window/ }, { pick: /^both/ }]);
	try {
		await r.run();
		assert.deepEqual(r.settings.hooks().quotaLimit, [{ window: "7d", run: "/mox {resetIn} x" }]);
		assert.equal(r.left(), 4);
		r.calls.length = 0; r.notes.length = 0;
		await r.run();
		assert.deepEqual(r.onDisk().hooks.quotaLimit, [{ run: "/mox {resetIn} x" }]);
		assert.deepEqual(r.settings.hooks(), { quotaLimit: [{ run: "/mox {resetIn} x" }], ignored: 0 });
		assert.equal(r.notes.length, 1);
	} finally { r.done(); }
});

test("delete a hook: removed from the file and from memory", async () => {
	const r = rig({ timing: true, hooks: { quotaLimit: [{ run: "/a" }, { run: "/b" }] } }, [EVENT, { pick: /^1\./ }, { pick: /^Delete hook/ }]);
	try {
		await r.run();
		assert.deepEqual(r.onDisk(), { timing: true, hooks: { quotaLimit: [{ run: "/b" }] } });
		assert.deepEqual(r.settings.hooks().quotaLimit, [{ run: "/b" }]);
		assert.deepEqual(r.notes, [["Claude relay hook deleted: quotaLimit (both): /a", "info"]]);
	} finally { r.done(); }
});

test("an invalid line (no leading /, only /) warns and changes nothing; the window is not asked", async () => {
	for (const bad of ["echo hi", "  not a command", "/", "  /  "]) {
		const r = rig({ hooks: { quotaLimit: [{ run: "/keep" }] } }, [EVENT, ADD, { text: bad }]);
		try {
			const before = readFileSync(r.file, "utf8");
			await r.run();
			assert.equal(r.left(), 0, bad);
			assert.equal(readFileSync(r.file, "utf8"), before, bad);
			assert.deepEqual(r.settings.hooks().quotaLimit, [{ run: "/keep" }], bad);
			assert.equal(r.notes.length, 1);
			assert.equal(r.notes[0][1], "warning");
			assert.equal(r.notes[0][0], "Invalid hook line: it must be a Pi command starting with / followed by something (for example /mox {resetIn} continue). Nothing changed.");
		} finally { r.done(); }
	}
	// editing an existing hook with an invalid line leaves it as it was
	const e = rig({ hooks: { quotaLimit: [{ run: "/keep" }] } }, [EVENT, { pick: /^1\./ }, { pick: /^Edit line/ }, { text: "oops" }]);
	try {
		await e.run();
		assert.deepEqual(e.settings.hooks().quotaLimit, [{ run: "/keep" }]);
		assert.equal(e.notes[0][1], "warning");
	} finally { e.done(); }
});

test("an empty editor answer or any cancelled dialog changes nothing and says nothing", async () => {
	const existing = { hooks: { quotaLimit: [{ window: "5h", run: "/keep" }] } };
	const flows: [string, unknown, Step[]][] = [
		["cancel the event select", existing, [null]],
		["cancel the hook select", existing, [EVENT, null]],
		["cancel the hook action select", existing, [EVENT, { pick: /^1\./ }, null]],
		["cancel the editor of an edit", existing, [EVENT, { pick: /^1\./ }, { pick: /^Edit line/ }, null]],
		["empty editor of an edit", existing, [EVENT, { pick: /^1\./ }, { pick: /^Edit line/ }, { text: "   \n " }]],
		["cancel the window select of a change", existing, [EVENT, { pick: /^1\./ }, { pick: /^Change window/ }, null]],
		["cancel the editor of an add", existing, [EVENT, ADD, null]],
		["empty editor of an add", existing, [EVENT, ADD, { text: "" }]],
		["cancel the window select of an add", existing, [EVENT, ADD, { text: "/mox {resetIn} " }, null]],
	];
	for (const [name, initial, steps] of flows) {
		const r = rig(initial, steps);
		try {
			const before = readFileSync(r.file, "utf8");
			await r.run();
			assert.equal(r.left(), 0, name);
			assert.equal(readFileSync(r.file, "utf8"), before, name);
			assert.deepEqual(r.settings.hooks().quotaLimit, [{ window: "5h", run: "/keep" }], name);
			assert.deepEqual(r.notes, [], name);
		} finally { r.done(); }
	}
	const none = rig(undefined, [EVENT, ADD, { text: "/mox {resetIn} " }, null]);
	try {
		await none.run();
		assert.equal(existsSync(none.file), false, "a cancelled add never creates the file");
		assert.deepEqual(none.settings.hooks().quotaLimit, []);
	} finally { none.done(); }
});

test("a failed save warns, the change still applies in memory; a UI that throws never breaks the command", async () => {
	const r = rig(undefined, [EVENT, ADD, { text: "/mox {resetIn} x" }, { pick: /^both/ }]);
	try {
		const target = join(r.dir, "real.json");
		writeFileSync(target, "{}");
		symlinkSync(target, join(r.dir, "link.json"));
		const settings = createSettings(join(r.dir, "link.json"));
		const hooks = createHooks({ hooks: () => settings.hooks(), send: () => {}, now: () => NOW });
		await editHooks({ ui: r.ui }, { settings, preview: (h) => hooks.preview(h), file: join(r.dir, "link.json") });
		assert.deepEqual(settings.hooks().quotaLimit, [{ run: "/mox {resetIn} x" }]);
		assert.equal(readFileSync(target, "utf8"), "{}");
		assert.deepEqual(r.notes, [["Could not save the setting; it applies until Pi restarts.", "warning"]]);
	} finally { r.done(); }
	const boom = rig();
	try {
		const ui = { ...boom.ui, select: async () => { throw new Error("dialog closed"); } };
		await editHooks({ ui }, { settings: boom.settings, preview: () => "", file: boom.file });
		assert.deepEqual(boom.notes, [["Claude relay hooks editor failed: dialog closed", "warning"]]);
	} finally { boom.done(); }
});

test("without dialogs (text mode) the editor warns how to edit the file by hand and opens nothing", async () => {
	const r = rig();
	try {
		assert.equal(canEditHooks({ ui: r.ui }), true);
		for (const ui of [{ notify: r.ui.notify }, { notify: r.ui.notify, select: r.ui.select }, { notify: r.ui.notify, editor: r.ui.editor }]) {
			assert.equal(canEditHooks({ ui }), false);
			await editHooks({ ui }, { settings: r.settings, preview: () => "", file: r.file });
		}
		assert.equal(canEditHooks(undefined), false);
		assert.equal(r.notes.length, 3);
		for (const [m, t] of r.notes) {
			assert.equal(t, "warning");
			assert.ok(m.includes("hooks.quotaLimit") && m.includes(r.file) && /restart Pi or \/reload/.test(m), m);
		}
		assert.equal(r.calls.length, 0);
		// hasUI false (print/JSON mode) is text mode even if the dialog methods exist
		assert.equal(canEditHooks({ ui: r.ui, hasUI: false }), false);
		await editHooks({ ui: r.ui, hasUI: false }, { settings: r.settings, preview: () => "", file: r.file });
		assert.equal(r.notes.length, 4);
	} finally { r.done(); }
});

/** Like `r.run()`, but `change` runs just before the `at`th dialog (1-based) answers: the file changes while the editor is open. */
function runWithFileChange(r: ReturnType<typeof rig>, at: number, change: () => void) {
	let n = 0;
	const hit = () => { if (++n === at) change(); };
	const ui = { ...r.ui, select: async (t: string, o: string[]) => { hit(); return r.ui.select(t, o); }, editor: async (t: string, p?: string) => { hit(); return r.ui.editor(t, p); } };
	const hooks = createHooks({ hooks: () => r.settings.hooks(), send: () => {}, now: () => NOW });
	return editHooks({ ui }, { settings: r.settings, preview: (h) => hooks.preview(h), file: r.file });
}
const writeHooks = (r: ReturnType<typeof rig>, quotaLimit: unknown[], extra: object = {}) => writeFileSync(r.file, JSON.stringify({ ...extra, hooks: { quotaLimit } }));

test("a valid hook added to the file after load survives an add, an edit and a delete made in the editor; memory equals the file", async () => {
	const initial = { timing: true, hooks: { quotaLimit: [{ run: "/a" }, { run: "/b" }] } };
	const added = { window: "7d", run: "/by-hand" };
	// add
	const add = rig(initial, [EVENT, ADD, { text: "/new" }, { pick: /^both/ }]);
	try {
		await runWithFileChange(add, 4, () => writeHooks(add, [{ run: "/a" }, { run: "/b" }, added], { timing: true }));
		assert.deepEqual(add.onDisk(), { timing: true, hooks: { quotaLimit: [{ run: "/a" }, { run: "/b" }, added, { run: "/new" }] } });
		assert.deepEqual(add.settings.hooks().quotaLimit, add.onDisk().hooks.quotaLimit);
	} finally { add.done(); }
	// edit line of /a
	const edit = rig(initial, [EVENT, { pick: /^1\./ }, { pick: /^Edit line/ }, { text: "/a2" }]);
	try {
		await runWithFileChange(edit, 4, () => writeHooks(edit, [{ run: "/a" }, { run: "/b" }, added], { timing: true }));
		assert.deepEqual(edit.onDisk(), { timing: true, hooks: { quotaLimit: [{ run: "/a2" }, { run: "/b" }, added] } });
		assert.deepEqual(edit.settings.hooks().quotaLimit, edit.onDisk().hooks.quotaLimit);
	} finally { edit.done(); }
	// change window of /b
	const win = rig(initial, [EVENT, { pick: /^2\./ }, { pick: /^Change window/ }, { pick: /^5h/ }]);
	try {
		await runWithFileChange(win, 4, () => writeHooks(win, [{ run: "/a" }, { run: "/b" }, added], { timing: true }));
		assert.deepEqual(win.onDisk().hooks.quotaLimit, [{ run: "/a" }, { window: "5h", run: "/b" }, added]);
	} finally { win.done(); }
	// delete /a
	const del = rig(initial, [EVENT, { pick: /^1\./ }, { pick: /^Delete hook/ }]);
	try {
		await runWithFileChange(del, 3, () => writeHooks(del, [{ run: "/a" }, { run: "/b" }, added], { timing: true }));
		assert.deepEqual(del.onDisk(), { timing: true, hooks: { quotaLimit: [{ run: "/b" }, added] } });
		assert.deepEqual(del.settings.hooks().quotaLimit, del.onDisk().hooks.quotaLimit);
		assert.deepEqual(del.notes, [["Claude relay hook deleted: quotaLimit (both): /a", "info"]]);
	} finally { del.done(); }
});

test("the hook is found by its window and line even when the file's order changed since load", async () => {
	const r = rig({ hooks: { quotaLimit: [{ run: "/a" }, { window: "5h", run: "/b" }] } }, [EVENT, { pick: /^2\./ }, { pick: /^Delete hook/ }]);
	try {
		await runWithFileChange(r, 3, () => writeHooks(r, [{ run: "/new-first" }, { run: "/a" }, { window: "5h", run: "/b" }]));
		assert.deepEqual(r.onDisk().hooks.quotaLimit, [{ run: "/new-first" }, { run: "/a" }]);
	} finally { r.done(); }
});

test("editing, re-windowing or deleting a hook that vanished from the file warns and changes nothing", async () => {
	const flows: [string, Step[], number][] = [
		["delete", [EVENT, { pick: /^1\./ }, { pick: /^Delete hook/ }], 3],
		["edit line", [EVENT, { pick: /^1\./ }, { pick: /^Edit line/ }, { text: "/changed" }], 4],
		["change window", [EVENT, { pick: /^1\./ }, { pick: /^Change window/ }, { pick: /^7d/ }], 4],
	];
	for (const [name, steps, at] of flows) {
		const r = rig({ keepalive: { enabled: true }, hooks: { quotaLimit: [{ run: "/gone" }] } }, steps);
		try {
			await runWithFileChange(r, at, () => writeHooks(r, [{ run: "/other" }], { keepalive: { enabled: true } }));
			const after = readFileSync(r.file, "utf8");
			assert.deepEqual(JSON.parse(after), { keepalive: { enabled: true }, hooks: { quotaLimit: [{ run: "/other" }] } }, name);
			assert.equal(r.notes.length, 1, name);
			assert.equal(r.notes[0][1], "warning", name);
			assert.match(r.notes[0][0], /no longer in .*s\.json.*Nothing changed/s, name);
			assert.deepEqual(r.settings.hooks().quotaLimit, [{ run: "/gone" }], `${name}: memory unchanged`);
		} finally { r.done(); }
	}
});
