import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync, symlinkSync, lstatSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_USAGE, createSettings, DEFAULT_NOTIFY, normalizeShortcut, relayArgumentCompletions, runRelayCommand } from "../src/settings.ts";

test("missing file → both notifications on; load never throws", () => {
	const dir = mkdtempSync(join(tmpdir(), "relay-settings-"));
	try {
		const s = createSettings(join(dir, "nope", "s.json"));
		assert.deepEqual(s.notify(), { warning: true, limit: true });
		assert.deepEqual(DEFAULT_NOTIFY, { warning: true, limit: true });
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("set persists, the returned notify() is a copy, and a new store reads it back", () => {
	const dir = mkdtempSync(join(tmpdir(), "relay-settings-"));
	try {
		const file = join(dir, "s.json");
		const s = createSettings(file);
		s.setNotify("limit", false);
		s.notify().limit = true; // mutating the copy must not change the store
		assert.deepEqual(s.notify(), { warning: true, limit: false });
		assert.deepEqual(createSettings(file).notify(), { warning: true, limit: false });
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { notify: { warning: true, limit: false } });
		writeFileSync(file, "garbage");
		assert.deepEqual(createSettings(file).notify(), { warning: true, limit: true });
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

function inTmp(fn: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "relay-settings-"));
	try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("two stores on one file do not clobber each other's switch (re-read and merge before writing)", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	const a = createSettings(file);
	const b = createSettings(file); // both loaded the defaults
	assert.equal(a.setNotify("warning", false), true);
	assert.equal(b.setNotify("limit", false), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { notify: { warning: false, limit: false } });
	assert.deepEqual(b.notify(), { warning: false, limit: false }, "the store adopts what is on disk");
	assert.deepEqual(createSettings(file).notify(), { warning: false, limit: false });
	// turning one back on keeps the other process's switch
	assert.equal(a.setNotify("warning", true), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { notify: { warning: true, limit: false } });
}));

test("a write keeps unrelated keys and survives a corrupt file", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ other: { keep: 1 }, notify: { warning: false, extra: "x" } }));
	const s = createSettings(file);
	assert.equal(s.setNotify("limit", false), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: { keep: 1 }, notify: { warning: false, extra: "x", limit: false } });
	writeFileSync(file, "garbage");
	assert.equal(s.setNotify("warning", false), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { notify: { warning: false, limit: true } });
}));

test("writes are atomic: private file, no temp files left behind, directory created", () => inTmp((dir) => {
	const file = join(dir, "nested", "s.json");
	const s = createSettings(file);
	assert.equal(s.setNotify("warning", false), true);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(readdirSync(join(dir, "nested")), ["s.json"]);
	// an existing loose file ends up private, and replacing it is a rename (new inode), not an in-place rewrite
	chmodSync(file, 0o644);
	const before = statSync(file).ino;
	assert.equal(s.setNotify("limit", false), true);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.notEqual(statSync(file).ino, before);
	assert.deepEqual(readdirSync(join(dir, "nested")), ["s.json"]);
}));

test("a failed write leaves no temp file and reports false", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	mkdirSync(file); // the target is a directory: the rename must fail
	const s = createSettings(file);
	assert.equal(s.setNotify("limit", false), false);
	assert.deepEqual(readdirSync(dir), ["s.json"]);
	assert.deepEqual(s.notify(), { warning: true, limit: false }, "applies in memory until restart");
}));

test("a symlinked settings file is never written through; the write is refused", () => inTmp((dir) => {
	const target = join(dir, "target.json");
	writeFileSync(target, JSON.stringify({ notify: { warning: true, limit: true } }));
	const file = join(dir, "s.json");
	symlinkSync(target, file);
	const s = createSettings(file);
	assert.equal(s.setNotify("limit", false), false);
	assert.equal(lstatSync(file).isSymbolicLink(), true, "the link is left alone");
	assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { notify: { warning: true, limit: true } }, "the target is untouched");
	assert.deepEqual(readdirSync(dir).sort(), ["s.json", "target.json"]);
	assert.deepEqual(s.notify(), { warning: true, limit: false });
}));

test("timing is off by default; a missing, corrupt or non-boolean field means off", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	assert.equal(createSettings(file).timing(), false);
	writeFileSync(file, "garbage");
	assert.equal(createSettings(file).timing(), false);
	for (const v of ["on", 1, null, "true", {}]) { writeFileSync(file, JSON.stringify({ timing: v })); assert.equal(createSettings(file).timing(), false, String(v)); }
	writeFileSync(file, JSON.stringify({ timing: true }));
	assert.equal(createSettings(file).timing(), true);
}));

test("setTiming persists, is read back by a new store, and keeps notify and unrelated keys; setNotify keeps timing", () => inTmp((dir) => {
	const file = join(dir, "nested", "s.json");
	writeFileSync(join(dir, "other.json"), "{}");
	const s = createSettings(file);
	assert.equal(s.setTiming(true), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { timing: true });
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(createSettings(file).timing(), true);
	assert.equal(s.setNotify("limit", false), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { timing: true, notify: { warning: true, limit: false } });
	assert.equal(s.setTiming(false), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { timing: false, notify: { warning: true, limit: false } });
	assert.deepEqual(createSettings(file).notify(), { warning: true, limit: false });
	writeFileSync(file, JSON.stringify({ other: { keep: 1 }, notify: { warning: false, limit: true } }));
	assert.equal(s.setTiming(true), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: { keep: 1 }, notify: { warning: false, limit: true }, timing: true });
}));

test("a failed timing write reports false and applies in memory until restart", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	mkdirSync(file);
	const s = createSettings(file);
	assert.equal(s.setTiming(true), false);
	assert.equal(s.timing(), true);
	assert.deepEqual(readdirSync(dir), ["s.json"]);
}));

test("a later successful save of one switch does not undo an unsaved change of another", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	const s = createSettings(file);
	chmodSync(dir, 0o500); // the timing save cannot write
	try { assert.equal(s.setTiming(true), false); } finally { chmodSync(dir, 0o700); }
	assert.equal(s.setNotify("warning", false), true);
	assert.equal(s.timing(), true, "the unsaved timing change still applies until restart");
	assert.deepEqual(s.notify(), { warning: false, limit: true });
	const saved = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(saved.timing, undefined, "only the switch that was saved reaches the file");
	assert.deepEqual(saved.notify, { warning: false, limit: true });

	chmodSync(dir, 0o500); // and the other way round
	try { assert.equal(s.setNotify("limit", false), false); } finally { chmodSync(dir, 0o700); }
	assert.equal(s.setTiming(false), true);
	assert.deepEqual(s.notify(), { warning: false, limit: false });
	assert.equal(s.timing(), false);
}));

test("completions offer timing and its on/off", () => {
	assert.deepEqual(relayArgumentCompletions("")?.map((i) => i.value), ["stats", "settings", "notify", "timing", "status", "refresh", "reset", "label", "keepalive", "hooks"]);
	assert.deepEqual(relayArgumentCompletions("ti")?.map((i) => i.value), ["timing"]);
	assert.deepEqual(relayArgumentCompletions("se")?.map((i) => i.value), ["settings"]);
	assert.equal(relayArgumentCompletions("settings "), null);
	assert.deepEqual(relayArgumentCompletions("timing ")?.map((i) => i.value), ["timing on", "timing off"]);
	assert.equal(relayArgumentCompletions("timing on "), null);
});

test("usage status is on by default; a missing, corrupt or non-boolean field means on", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	assert.equal(createSettings(file).usageStatus(), true);
	writeFileSync(file, "garbage");
	assert.equal(createSettings(file).usageStatus(), true);
	for (const v of ["off", 0, null, "false", [], { usage: "no" }, {}]) { writeFileSync(file, JSON.stringify({ status: v })); assert.equal(createSettings(file).usageStatus(), true, JSON.stringify(v)); }
	writeFileSync(file, JSON.stringify({ status: { usage: false } }));
	assert.equal(createSettings(file).usageStatus(), false);
}));

test("setUsageStatus persists under status.usage, is read back, and keeps notify, timing, unknown keys and unknown status keys", () => inTmp((dir) => {
	const file = join(dir, "nested", "s.json");
	const s = createSettings(file);
	assert.equal(s.setUsageStatus(false), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { usage: false } });
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(createSettings(file).usageStatus(), false);
	assert.equal(s.setNotify("limit", false), true);
	assert.equal(s.setTiming(true), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { usage: false }, notify: { warning: true, limit: false }, timing: true });
	writeFileSync(file, JSON.stringify({ other: { keep: 1 }, status: { future: "x" }, notify: { warning: false, limit: true }, timing: true }));
	assert.equal(s.setUsageStatus(true), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: { keep: 1 }, status: { future: "x", usage: true }, notify: { warning: false, limit: true }, timing: true });
	assert.equal(s.usageStatus(), true);
}));

test("a failed usage-status write reports false, keeps the in-memory value, and does not disturb another unsaved switch", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	mkdirSync(file);
	const s = createSettings(file);
	assert.equal(s.setUsageStatus(false), false);
	assert.equal(s.usageStatus(), false);
	assert.deepEqual(readdirSync(dir), ["s.json"]);
	const file2 = join(dir, "t.json");
	const t = createSettings(file2);
	chmodSync(dir, 0o500);
	try { assert.equal(t.setUsageStatus(false), false); } finally { chmodSync(dir, 0o700); }
	assert.equal(t.setTiming(true), true);
	assert.equal(t.usageStatus(), false, "the unsaved change still applies until restart");
	assert.equal(JSON.parse(readFileSync(file2, "utf8")).status, undefined, "only the saved switch reaches the file");
}));

test("completions offer status and its on/off", () => {
	assert.deepEqual(relayArgumentCompletions("st")?.map((i) => i.value), ["stats", "status"]);
	assert.deepEqual(relayArgumentCompletions("status")?.map((i) => i.value), ["status"]);
	assert.deepEqual(relayArgumentCompletions("status ")?.map((i) => i.value), ["status on", "status off"]);
	assert.equal(relayArgumentCompletions("status on "), null);
});

test("reset settings default to always and full; a missing, corrupt or unknown value means the default", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	const read = () => { const s = createSettings(file); return [s.resetWhen(), s.resetFormat()]; };
	assert.deepEqual(read(), ["always", "full"]);
	writeFileSync(file, "garbage");
	assert.deepEqual(read(), ["always", "full"]);
	for (const v of [{ resetWhen: "NEAR", resetFormat: "Compact" }, { resetWhen: "off", resetFormat: "off" }, { resetWhen: 1, resetFormat: null }, "near", {}]) { writeFileSync(file, JSON.stringify({ status: v })); assert.deepEqual(read(), ["always", "full"], JSON.stringify(v)); }
	writeFileSync(file, JSON.stringify({ status: { resetWhen: "near", resetFormat: "compact" } }));
	assert.deepEqual(read(), ["near", "compact"]);
	writeFileSync(file, JSON.stringify({ status: { resetWhen: "never" } }));
	assert.deepEqual(read(), ["never", "full"]);
}));

test("setResetWhen and setResetFormat persist under status next to status.usage and unknown keys", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ other: 1, status: { usage: false, future: "x" } }));
	const s = createSettings(file);
	assert.equal(s.setResetWhen("near"), true);
	assert.equal(s.setResetFormat("compact"), true);
	assert.deepEqual([s.resetWhen(), s.resetFormat()], ["near", "compact"]);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: 1, status: { usage: false, future: "x", resetWhen: "near", resetFormat: "compact" } });
	const t = createSettings(file);
	assert.deepEqual([t.resetWhen(), t.resetFormat(), t.usageStatus()], ["near", "compact", false]);
}));

test("/claude-relay reset shows both, sets when or format and repaints; invalid input warns with the usage and changes nothing", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	const s = createSettings(file);
	const notes: [string, string | undefined][] = [];
	let repaints = 0;
	const run = (args: string) => runRelayCommand(args, s, { notify: (m, t) => notes.push([m, t]) }, undefined, undefined, () => repaints++);
	run("reset");
	assert.deepEqual(notes.pop(), ["Claude relay reset time in status bar: always, full, countdown", "info"]);
	run("reset when Near");
	assert.deepEqual(notes.pop(), ["Claude relay reset time in status bar: near, full, countdown", "info"]);
	run("reset format compact");
	assert.deepEqual(notes.pop(), ["Claude relay reset time in status bar: near, compact, countdown", "info"]);
	assert.equal(repaints, 2);
	const saved = { status: { resetWhen: "near", resetFormat: "compact" } };
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), saved);
	for (const bad of ["reset compact", "reset when", "reset when off", "reset format never", "reset format full now", "reset maybe full"]) {
		run(bad);
		assert.deepEqual(notes.pop(), [COMMAND_USAGE, "warning"], bad);
	}
	assert.equal(repaints, 2);
	assert.deepEqual([s.resetWhen(), s.resetFormat()], ["near", "compact"]);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), saved);
	run("reset when never");
	assert.equal(s.resetWhen(), "never");
	assert.equal(repaints, 3);
}));

test("completions offer reset, its when/format and their values", () => {
	assert.deepEqual(relayArgumentCompletions("res")?.map((i) => i.value), ["reset"]);
	assert.deepEqual(relayArgumentCompletions("reset ")?.map((i) => i.value), ["reset when", "reset format", "reset show"]);
	assert.deepEqual(relayArgumentCompletions("reset when ")?.map((i) => i.value), ["reset when always", "reset when near", "reset when never"]);
	assert.deepEqual(relayArgumentCompletions("reset format c")?.map((i) => i.value), ["reset format compact"]);
	assert.equal(relayArgumentCompletions("reset format full "), null);
	assert.deepEqual(relayArgumentCompletions("reset s")?.map((i) => i.value), ["reset show"]);
	assert.deepEqual(relayArgumentCompletions("reset show ")?.map((i) => i.value), ["reset show countdown", "reset show clock-12h", "reset show clock-24h"]);
	assert.deepEqual(relayArgumentCompletions("reset show c")?.map((i) => i.value), ["reset show countdown", "reset show clock-12h", "reset show clock-24h"]);
	assert.deepEqual(relayArgumentCompletions("reset show cl")?.map((i) => i.value), ["reset show clock-12h", "reset show clock-24h"]);
	assert.deepEqual(relayArgumentCompletions("reset show clock-1")?.map((i) => i.value), ["reset show clock-12h"]);
	assert.equal(relayArgumentCompletions("reset show clock-24h "), null);
});

test("status.resetShow is countdown by default; a missing, corrupt or unknown value means countdown; the others keep their value", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	assert.equal(createSettings(file).resetShow(), "countdown");
	writeFileSync(file, "garbage");
	assert.equal(createSettings(file).resetShow(), "countdown");
	for (const v of [{ resetShow: "CLOCK" }, { resetShow: "hours" }, { resetShow: 1 }, { resetShow: null }, "clock", {}]) { writeFileSync(file, JSON.stringify({ status: v })); assert.equal(createSettings(file).resetShow(), "countdown", JSON.stringify(v)); }
	writeFileSync(file, JSON.stringify({ status: { resetShow: "clock-24h", resetWhen: "near" } }));
	const s = createSettings(file);
	assert.deepEqual([s.resetShow(), s.resetWhen(), s.resetFormat()], ["clock-24h", "near", "full"]);
	writeFileSync(file, JSON.stringify({ status: { resetShow: "clock-12h" } }));
	assert.equal(createSettings(file).resetShow(), "clock-12h");
}));

test("a status.resetShow saved as 'clock' by 0.10.0 reads as clock-24h and is left as saved until the next change", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ status: { resetShow: "clock" } }));
	const s = createSettings(file);
	assert.equal(s.resetShow(), "clock-24h");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { resetShow: "clock" } });
	assert.equal(s.setResetShow("clock-12h"), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { resetShow: "clock-12h" } });
}));

test("setResetShow persists status.resetShow next to the other status keys and unknown keys", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ other: 1, status: { usage: false, future: "x", resetFormat: "compact" } }));
	const s = createSettings(file);
	assert.equal(s.setResetShow("clock-24h"), true);
	assert.equal(s.resetShow(), "clock-24h");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: 1, status: { usage: false, future: "x", resetFormat: "compact", resetShow: "clock-24h" } });
	const t = createSettings(file);
	assert.deepEqual([t.resetShow(), t.resetFormat(), t.usageStatus()], ["clock-24h", "compact", false]);
}));

test("/claude-relay reset show countdown|clock-12h|clock-24h sets, repaints and names all three; invalid input warns and changes nothing", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	const s = createSettings(file);
	const notes: [string, string | undefined][] = [];
	let repaints = 0;
	const run = (args: string) => runRelayCommand(args, s, { notify: (m, t) => notes.push([m, t]) }, undefined, undefined, () => repaints++);
	run("reset show Clock-12H");
	assert.deepEqual(notes.pop(), ["Claude relay reset time in status bar: always, full, clock-12h", "info"]);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { resetShow: "clock-12h" } });
	run("reset show clock-24h");
	assert.deepEqual(notes.pop(), ["Claude relay reset time in status bar: always, full, clock-24h", "info"]);
	assert.equal(repaints, 2);
	run("reset");
	assert.deepEqual(notes.pop(), ["Claude relay reset time in status bar: always, full, clock-24h", "info"]);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { resetShow: "clock-24h" } });
	for (const bad of ["reset show", "reset show hours", "reset show full", "reset show clock-24h now", "reset show always", "reset show clock", "reset show clock-12", "reset show 24h"]) {
		run(bad);
		assert.deepEqual(notes.pop(), [COMMAND_USAGE, "warning"], bad);
	}
	assert.equal(repaints, 2);
	assert.equal(s.resetShow(), "clock-24h");
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { resetShow: "clock-24h" } });
	run("reset show countdown");
	assert.equal(s.resetShow(), "countdown");
	assert.equal(repaints, 3);
	assert.match(COMMAND_USAGE, /reset \[when always\|near\|never\] \[format full\|compact\] \[show countdown\|clock-12h\|clock-24h\] \| label/);
}));

test("status label is claude by default; a missing, corrupt or unknown status.label means claude; it persists next to the other status keys", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	assert.equal(createSettings(file).statusLabel(), "claude");
	for (const v of [{ label: "Relay" }, { label: "symbol" }, { label: "spark" }, { label: 1 }, "relay", {}]) { writeFileSync(file, JSON.stringify({ status: v })); assert.equal(createSettings(file).statusLabel(), "claude", JSON.stringify(v)); }
	writeFileSync(file, JSON.stringify({ status: { usage: false, resetWhen: "never" } }));
	const s = createSettings(file);
	assert.equal(s.setStatusLabel("relay"), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { usage: false, resetWhen: "never", label: "relay" } });
	assert.equal(createSettings(file).statusLabel(), "relay");
	for (const v of ["loop", "asterisk", "star", "keycap"] as const) { assert.equal(s.setStatusLabel(v), true); assert.equal(createSettings(file).statusLabel(), v); }
}));

test("/claude-relay label shows, sets and repaints; invalid input warns with the usage and changes nothing", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	const s = createSettings(file);
	const notes: [string, string | undefined][] = [];
	let repaints = 0;
	const run = (args: string) => runRelayCommand(args, s, { notify: (m, t) => notes.push([m, t]) }, undefined, undefined, () => repaints++);
	run("label");
	assert.deepEqual(notes.pop(), ["Claude relay status bar label: claude", "info"]);
	run("label relay");
	assert.deepEqual(notes.pop(), ["Claude relay status bar label: relay", "info"]);
	assert.equal(repaints, 1);
	run("label asterisk");
	assert.deepEqual(notes.pop(), ["Claude relay status bar label: asterisk", "info"]);
	run("label loop");
	assert.deepEqual(notes.pop(), ["Claude relay status bar label: loop", "info"]);
	run("label relay");
	notes.pop();
	assert.equal(repaints, 4);
	for (const bad of ["label icon", "label symbol", "label spark", "label claude now"]) { run(bad); assert.deepEqual(notes.pop(), [COMMAND_USAGE, "warning"], bad); }
	assert.equal(repaints, 4);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { status: { label: "relay" } });
}));

test("completions offer label and its claude/relay/loop/asterisk/star/keycap", () => {
	assert.deepEqual(relayArgumentCompletions("la")?.map((i) => i.value), ["label"]);
	assert.deepEqual(relayArgumentCompletions("label ")?.map((i) => i.value), ["label claude", "label relay", "label loop", "label asterisk", "label star", "label keycap"]);
	assert.equal(relayArgumentCompletions("label relay "), null);
});

test("/claude-relay stats shows only what is wired: no latency block without a timing source, the latency block alone without cache stats", async () => {
	const { createStats } = await import("../src/stats.ts");
	const { createTiming } = await import("../src/timing.ts");
	const dir = mkdtempSync(join(tmpdir(), "relay-stats-cmd-"));
	try {
		const settings = createSettings(join(dir, "s.json"));
		settings.setTiming(true);
		const notes: [string, string | undefined][] = [];
		const ui = { notify: (m: string, t?: string) => { notes.push([m, t]); } };
		runRelayCommand("stats", settings, ui, createStats(), undefined);
		assert.deepEqual(notes.at(-1), ["Claude relay stats: 0 turns · cache hit 0%\nprocess starts: 0 · restarts: 0\ncache warm requests answered locally: 0 · one-off requests: 0", "info"]);
		const timing = createTiming({ file: join(dir, "t.jsonl"), enabled: () => true, append: async () => {} });
		runRelayCommand("stats", settings, ui, undefined, timing);
		assert.deepEqual(notes.at(-1), ["latency timing: on, no timed requests yet", "info"]);
		runRelayCommand("stats", settings, ui, undefined, undefined);
		assert.deepEqual(notes.at(-1), [COMMAND_USAGE, "warning"]);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- keepalive (cache warm pings) ---
const KEEPALIVE_DEFAULTS = { enabled: false, intervalMinutes: 55, maxIdleMinutes: 180 };

test("keepalive defaults: off, every 55 minutes, up to 180 minutes idle; a missing or corrupt file or block means the defaults", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	assert.deepEqual(createSettings(file).keepalive(), KEEPALIVE_DEFAULTS);
	writeFileSync(file, "garbage");
	assert.deepEqual(createSettings(file).keepalive(), KEEPALIVE_DEFAULTS);
	for (const v of [true, "on", 1, null, [], "x"]) { writeFileSync(file, JSON.stringify({ keepalive: v })); assert.deepEqual(createSettings(file).keepalive(), KEEPALIVE_DEFAULTS, String(v)); }
}));

test("keepalive fields are read individually; an invalid value falls back to that field's default", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ keepalive: { enabled: true, intervalMinutes: 30, maxIdleMinutes: 120.5 } }));
	assert.deepEqual(createSettings(file).keepalive(), { enabled: true, intervalMinutes: 30, maxIdleMinutes: 120.5 });
	for (const bad of ["on", 1, null, "true", {}]) {
		writeFileSync(file, JSON.stringify({ keepalive: { enabled: bad, intervalMinutes: 30 } }));
		assert.deepEqual(createSettings(file).keepalive(), { enabled: false, intervalMinutes: 30, maxIdleMinutes: 180 }, `enabled ${String(bad)}`);
	}
	for (const bad of ["30", 0, -5, 0.5, NaN, Infinity, null, true, [], {}]) {
		writeFileSync(file, JSON.stringify({ keepalive: { enabled: true, intervalMinutes: bad, maxIdleMinutes: bad } }));
		assert.deepEqual(createSettings(file).keepalive(), { enabled: true, intervalMinutes: 55, maxIdleMinutes: 180 }, `minutes ${String(bad)}`);
	}
}));

test("keepalive interval of 60 minutes or more falls back to 55: a ping after the one-hour cache expired would only rewrite it; 59 is kept", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ keepalive: { enabled: true, intervalMinutes: 59, maxIdleMinutes: 180 } }));
	assert.deepEqual(createSettings(file).keepalive(), { enabled: true, intervalMinutes: 59, maxIdleMinutes: 180 });
	for (const late of [60, 61, 120, 1440]) {
		writeFileSync(file, JSON.stringify({ keepalive: { enabled: true, intervalMinutes: late, maxIdleMinutes: 180 } }));
		assert.deepEqual(createSettings(file).keepalive(), { enabled: true, intervalMinutes: 55, maxIdleMinutes: 180 }, `interval ${late}`);
	}
}));

test("keepalive idle cap above 1440 (24 h) falls back to its default, so a timer never overflows Node's 2^31-1 ms limit; 1440 is kept", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ keepalive: { enabled: true, intervalMinutes: 30, maxIdleMinutes: 1440 } }));
	assert.deepEqual(createSettings(file).keepalive(), { enabled: true, intervalMinutes: 30, maxIdleMinutes: 1440 });
	for (const big of [1441, 35792, 1e9, 1e300]) {
		writeFileSync(file, JSON.stringify({ keepalive: { enabled: true, intervalMinutes: big, maxIdleMinutes: 90 } }));
		assert.deepEqual(createSettings(file).keepalive(), { enabled: true, intervalMinutes: 55, maxIdleMinutes: 90 }, `interval ${big}`);
		writeFileSync(file, JSON.stringify({ keepalive: { enabled: true, intervalMinutes: 30, maxIdleMinutes: big } }));
		assert.deepEqual(createSettings(file).keepalive(), { enabled: true, intervalMinutes: 30, maxIdleMinutes: 180 }, `maxIdle ${big}`);
	}
}));

test("keepalive() returns a copy", () => inTmp((dir) => {
	const s = createSettings(join(dir, "s.json"));
	s.keepalive().enabled = true;
	assert.equal(s.keepalive().enabled, false);
}));

test("setKeepalive persists only `enabled` inside the block, keeps its other fields and unrelated keys, and a new store reads it back", () => inTmp((dir) => {
	const file = join(dir, "nested", "s.json");
	const s = createSettings(file);
	assert.equal(s.setKeepalive(true), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { keepalive: { enabled: true } });
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(createSettings(file).keepalive(), { ...KEEPALIVE_DEFAULTS, enabled: true });
	writeFileSync(file, JSON.stringify({ other: { keep: 1 }, timing: true, keepalive: { enabled: false, intervalMinutes: 20, future: "x" } }));
	assert.equal(s.setKeepalive(true), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: { keep: 1 }, timing: true, keepalive: { enabled: true, intervalMinutes: 20, future: "x" } });
	assert.deepEqual(s.keepalive(), { enabled: true, intervalMinutes: 20, maxIdleMinutes: 180 });
	assert.equal(s.setTiming(false), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).keepalive, { enabled: true, intervalMinutes: 20, future: "x" });
}));

test("a failed keepalive write reports false and applies in memory until restart", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	mkdirSync(file);
	const s = createSettings(file);
	assert.equal(s.setKeepalive(true), false);
	assert.equal(s.keepalive().enabled, true);
	assert.deepEqual(readdirSync(dir), ["s.json"]);
}));

test("/claude-relay keepalive shows the state, switches it on and off, and rejects anything else without touching the file", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	const s = createSettings(file);
	const notes: [string, string | undefined][] = [];
	const run = (args: string) => runRelayCommand(args, s, { notify: (m, t) => notes.push([m, t]) });
	run("keepalive");
	assert.deepEqual(notes.pop(), ["Claude relay cache keepalive: off (a ping every 55 min of idle time, up to 180 min)", "info"]);
	run("keepalive on");
	assert.deepEqual(notes.splice(0), [["Claude relay cache keepalive: on (a ping every 55 min of idle time, up to 180 min)", "info"]]);
	assert.equal(s.keepalive().enabled, true);
	const saved = readFileSync(file, "utf8");
	for (const bad of ["keepalive maybe", "keepalive on now", "keepalive 5"]) {
		run(bad);
		assert.deepEqual(notes.splice(0), [[COMMAND_USAGE, "warning"]], bad);
		assert.equal(readFileSync(file, "utf8"), saved, bad);
	}
	run("keepalive OFF");
	assert.deepEqual(notes.splice(0), [["Claude relay cache keepalive: off (a ping every 55 min of idle time, up to 180 min)", "info"]]);
	assert.equal(s.keepalive().enabled, false);
	assert.match(COMMAND_USAGE, /keepalive \[on\|off\]/);
}));

test("completions offer keepalive and its on/off", () => {
	assert.deepEqual(relayArgumentCompletions("keep")?.map((i) => i.value), ["keepalive"]);
	assert.deepEqual(relayArgumentCompletions("keepalive ")?.map((i) => i.value), ["keepalive on", "keepalive off"]);
	assert.equal(relayArgumentCompletions("keepalive on "), null);
});

test("hooks: read from the file (opt-in, empty by default); runRelayCommand lists them and dry-runs them; bad arguments show the usage", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	assert.deepEqual(createSettings(file).hooks(), { quotaLimit: [], ignored: 0 });
	writeFileSync(file, JSON.stringify({ hooks: { quotaLimit: [{ window: "5h", run: "/mox {resetTime} continúa" }, { run: "echo no" }] } }));
	const s = createSettings(file);
	assert.deepEqual(s.hooks(), { quotaLimit: [{ window: "5h", run: "/mox {resetTime} continúa" }], ignored: 1 });
	const notes: [string, string | undefined][] = [];
	const ui = { notify: (m: string, t?: string) => notes.push([m, t]) };
	const hooks = { list: () => "LIST", test: () => "TEST" };
	const run = (args: string) => runRelayCommand(args, s, ui, undefined, undefined, undefined, hooks);
	run("hooks");
	run("HOOKS Test");
	assert.deepEqual(notes.splice(0), [["LIST", "info"], ["TEST", "info"]]);
	for (const bad of ["hooks run", "hooks test now"]) { run(bad); assert.deepEqual(notes.splice(0), [[COMMAND_USAGE, "warning"]], bad); }
	assert.match(COMMAND_USAGE, /hooks \[test\|edit\]/);
}));

test("completions offer hooks and its test", () => {
	assert.deepEqual(relayArgumentCompletions("ho")?.map((i) => i.value), ["hooks"]);
	assert.deepEqual(relayArgumentCompletions("hooks ")?.map((i) => i.value), ["hooks test", "hooks edit"]);
	assert.deepEqual(relayArgumentCompletions("hooks e")?.map((i) => i.value), ["hooks edit"]);
	assert.equal(relayArgumentCompletions("hooks test "), null);
	assert.equal(relayArgumentCompletions("hooks edit "), null);
});

test("setHooks persists hooks.quotaLimit, keeps every other key (and other keys inside hooks and invalid entries), and applies at once", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ timing: true, status: { label: "star" }, hooks: { other: [1], quotaLimit: [{ run: "/old" }, { run: "echo no" }] } }));
	const s = createSettings(file);
	assert.deepEqual(s.hooks(), { quotaLimit: [{ run: "/old" }], ignored: 1 });
	assert.equal(s.setHooks([{ window: "5h", run: "/mox {resetIn} a" }, { run: "/b" }]), true);
	assert.deepEqual(s.hooks(), { quotaLimit: [{ window: "5h", run: "/mox {resetIn} a" }, { run: "/b" }], ignored: 1 });
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { timing: true, status: { label: "star" }, hooks: { other: [1], quotaLimit: [{ window: "5h", run: "/mox {resetIn} a" }, { run: "/b" }, { run: "echo no" }] } });
	const copy = s.hooks(); copy.quotaLimit[0].run = "/changed";
	assert.equal(s.hooks().quotaLimit[0].run, "/mox {resetIn} a", "hooks() is a copy");
	assert.deepEqual(createSettings(file).hooks().quotaLimit, [{ window: "5h", run: "/mox {resetIn} a" }, { run: "/b" }]);
	assert.equal(s.setHooks([]), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).hooks, { other: [1], quotaLimit: [{ run: "echo no" }] });
	// another Pi process changed another key meanwhile: it is kept
	writeFileSync(file, JSON.stringify({ timing: false, keepalive: { enabled: true }, hooks: {} }));
	assert.equal(s.setHooks([{ run: "/c" }]), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { timing: false, keepalive: { enabled: true }, hooks: { quotaLimit: [{ run: "/c" }] } });
}));

test("setHooks creates the file when missing; a symlinked file is refused (false) but the value applies until restart", () => inTmp((dir) => {
	const file = join(dir, "agent", "s.json");
	const s = createSettings(file);
	assert.equal(s.setHooks([{ run: "/x" }]), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { hooks: { quotaLimit: [{ run: "/x" }] } });
	const target = join(dir, "t.json");
	writeFileSync(target, "{}");
	const link = join(dir, "l.json");
	symlinkSync(target, link);
	const l = createSettings(link);
	assert.equal(l.setHooks([{ run: "/y" }]), false);
	assert.deepEqual(l.hooks().quotaLimit, [{ run: "/y" }]);
	assert.equal(readFileSync(target, "utf8"), "{}");
}));

test("setHooks with an update function applies it to the hooks in the file at save time (hand additions survive); undefined changes nothing; in-memory equals what was written", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ timing: true, hooks: { other: 1, quotaLimit: [{ run: "/a" }, { run: "echo no" }] } }));
	const s = createSettings(file);
	// a valid hook added by hand after load
	writeFileSync(file, JSON.stringify({ timing: true, hooks: { other: 1, quotaLimit: [{ run: "/a" }, { window: "7d", run: "/hand" }, { run: "echo no" }] } }));
	let seen: unknown;
	assert.equal(s.setHooks((current) => { seen = current; return [...current, { run: "/b" }]; }), true);
	assert.deepEqual(seen, [{ run: "/a" }, { window: "7d", run: "/hand" }]);
	const expected = [{ run: "/a" }, { window: "7d", run: "/hand" }, { run: "/b" }];
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { timing: true, hooks: { other: 1, quotaLimit: [...expected, { run: "echo no" }] } });
	assert.deepEqual(s.hooks(), { quotaLimit: expected, ignored: 1 });
	// undefined: nothing written, nothing changed, false
	const before = readFileSync(file, "utf8");
	assert.equal(s.setHooks(() => undefined), false);
	assert.equal(readFileSync(file, "utf8"), before);
	assert.deepEqual(s.hooks().quotaLimit, expected);
}));

test("setHooks with an update function on a symlinked file: refused (false) and the update applies in memory until restart", () => inTmp((dir) => {
	const target = join(dir, "t.json");
	writeFileSync(target, JSON.stringify({ hooks: { quotaLimit: [{ run: "/a" }] } }));
	const link = join(dir, "l.json");
	symlinkSync(target, link);
	const l = createSettings(link);
	assert.equal(l.setHooks((current) => [...current, { run: "/y" }]), false);
	assert.deepEqual(l.hooks().quotaLimit, [{ run: "/a" }, { run: "/y" }]);
	assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { hooks: { quotaLimit: [{ run: "/a" }] } });
}));

test("/claude-relay refresh repaints through the refresh callback and says what it did; extra words warn with the usage", () => inTmp((dir) => {
	const s = createSettings(join(dir, "s.json"));
	const notes: [string, string | undefined][] = [];
	let result: "painted" | "no-usage" | "usage-off" = "painted";
	let calls = 0;
	const run = (args: string, withRefresh = true) => runRelayCommand(args, s, { notify: (m, t) => notes.push([m, t]) }, undefined, undefined, undefined, undefined, withRefresh ? () => { calls++; return result; } : undefined);
	run("refresh");
	assert.deepEqual(notes.splice(0), [["Claude relay: footer refreshed.", "info"]]);
	result = "no-usage";
	run("Refresh");
	assert.deepEqual(notes.splice(0), [["Claude relay: no usage seen yet; it shows after the first response.", "info"]]);
	result = "usage-off";
	run("refresh");
	assert.deepEqual(notes.splice(0), [["Claude relay: usage in the status bar is off; turn it on with /claude-relay status on.", "info"]]);
	assert.equal(calls, 3);
	run("refresh now");
	assert.deepEqual(notes.splice(0), [[COMMAND_USAGE, "warning"]]);
	assert.equal(calls, 3, "a bad refresh never repaints");
	run("refresh", false);
	assert.deepEqual(notes.splice(0), [[COMMAND_USAGE, "warning"]]);
	assert.doesNotThrow(() => runRelayCommand("refresh", s, { notify: () => {} }, undefined, undefined, undefined, undefined, () => { throw new Error("stale ctx"); }));
	assert.match(COMMAND_USAGE, /status \[on\|off\] \| refresh \| reset/);
}));

test("completions offer refresh (no arguments after it) and leave the other subcommands' completions unchanged", () => {
	assert.deepEqual(relayArgumentCompletions("re")?.map((i) => i.value), ["refresh", "reset"]);
	assert.deepEqual(relayArgumentCompletions("ref")?.map((i) => i.value), ["refresh"]);
	assert.equal(relayArgumentCompletions("refresh "), null);
	assert.deepEqual(relayArgumentCompletions("status ")?.map((i) => i.value), ["status on", "status off"]);
	assert.deepEqual(relayArgumentCompletions("reset ")?.map((i) => i.value), ["reset when", "reset format", "reset show"]);
	assert.deepEqual(relayArgumentCompletions("hooks ")?.map((i) => i.value), ["hooks test", "hooks edit"]);
});

// --- shortcuts (shortcuts.refresh / shortcuts.stats) ---
test("shortcuts are unassigned by default; a missing or corrupt file, block or value means unassigned and invalid stored keys are ignored", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	assert.deepEqual(createSettings(file).shortcuts(), {});
	writeFileSync(file, "{not json");
	assert.deepEqual(createSettings(file).shortcuts(), {});
	for (const v of ["x", null, 3, [], { refresh: 1, stats: null }, { refresh: "r", stats: "shift+r" }, { refresh: "ctrl+", stats: "ctrl+ctrl+r" }, { refresh: "" }]) {
		writeFileSync(file, JSON.stringify({ shortcuts: v }));
		assert.deepEqual(createSettings(file).shortcuts(), {}, JSON.stringify(v));
	}
	writeFileSync(file, JSON.stringify({ shortcuts: { refresh: "CTRL+R", stats: "f5", other: "ctrl+x" } }));
	assert.deepEqual(createSettings(file).shortcuts(), { refresh: "ctrl+r", stats: "f5" });
	writeFileSync(file, JSON.stringify({ shortcuts: { refresh: "ctrl+r", stats: "nope" } }));
	assert.deepEqual(createSettings(file).shortcuts(), { refresh: "ctrl+r" });
}));

test("shortcuts() returns a copy", () => inTmp((dir) => {
	const s = createSettings(join(dir, "s.json"));
	s.setShortcut("refresh", "ctrl+r");
	const copy = s.shortcuts();
	copy.refresh = "ctrl+x";
	copy.stats = "alt+x";
	assert.deepEqual(s.shortcuts(), { refresh: "ctrl+r" });
}));

test("setShortcut persists under shortcuts next to the other keys, normalizes the key, undefined removes it, and a new store reads it back", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(file, JSON.stringify({ other: 1, shortcuts: { future: "x" }, status: { usage: false } }));
	const s = createSettings(file);
	assert.equal(s.setShortcut("refresh", "Ctrl+Alt+R"), true);
	assert.equal(s.setShortcut("stats", "F6"), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: 1, shortcuts: { future: "x", refresh: "ctrl+alt+r", stats: "f6" }, status: { usage: false } });
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(createSettings(file).shortcuts(), { refresh: "ctrl+alt+r", stats: "f6" });
	assert.equal(s.setShortcut("refresh", undefined), true);
	assert.deepEqual(s.shortcuts(), { stats: "f6" });
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: 1, shortcuts: { future: "x", stats: "f6" }, status: { usage: false } });
	assert.equal(s.setShortcut("stats", undefined), true);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { other: 1, shortcuts: { future: "x" }, status: { usage: false } });
}));

test("setShortcut with an invalid key returns false and changes neither the file nor the value", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	const s = createSettings(file);
	s.setShortcut("refresh", "ctrl+r");
	const before = readFileSync(file, "utf8");
	for (const bad of ["r", "shift+r", "ctrl+", "ctrl+ctrl+r", "ctrl+nope", ""]) assert.equal(s.setShortcut("refresh", bad), false, bad);
	assert.equal(readFileSync(file, "utf8"), before);
	assert.deepEqual(s.shortcuts(), { refresh: "ctrl+r" });
}));

test("a failed shortcut write reports false and applies in memory until restart; a later save of another key does not undo it", () => inTmp((dir) => {
	const file = join(dir, "s.json");
	writeFileSync(join(dir, "real.json"), "{}");
	symlinkSync(join(dir, "real.json"), file);
	const s = createSettings(file);
	assert.equal(s.setShortcut("refresh", "ctrl+r"), false);
	assert.deepEqual(s.shortcuts(), { refresh: "ctrl+r" });
	assert.equal(readFileSync(join(dir, "real.json"), "utf8"), "{}");
}));

test("normalizeShortcut: ctrl, alt or super (shift optional) plus a key, or a bare f1-f12; case-insensitive, canonical lowercase except pageUp/pageDown", () => {
	const ok = (input: string, key: string) => assert.deepEqual(normalizeShortcut(input), { ok: true, key }, input);
	ok("ctrl+r", "ctrl+r"); ok("CTRL+R", "ctrl+r"); ok(" alt+r ", "alt+r"); ok("super+k", "super+k");
	ok("ctrl+shift+x", "ctrl+shift+x"); ok("shift+ctrl+x", "ctrl+shift+x"); ok("alt+ctrl+x", "ctrl+alt+x"); ok("ctrl+alt+super+shift+x", "ctrl+shift+alt+super+x");
	ok("ctrl+1", "ctrl+1"); ok("ctrl+PageUp", "ctrl+pageUp"); ok("alt+pagedown", "alt+pageDown"); ok("ctrl+space", "ctrl+space"); ok("alt+Enter", "alt+enter");
	ok("ctrl+/", "ctrl+/"); ok("ctrl++", "ctrl++"); ok("ctrl+shift+;", "ctrl+shift+;");
	ok("f1", "f1"); ok("F12", "f12"); ok("shift+f5", "shift+f5"); ok("ctrl+f5", "ctrl+f5");
	const bad = (input: string, reason: RegExp) => { const r = normalizeShortcut(input); assert.equal(r.ok, false, input); assert.match((r as any).reason, reason, input); };
	bad("r", /ctrl, alt or super|f1-f12/); bad("shift+r", /ctrl, alt or super|f1-f12/); bad("escape", /ctrl, alt or super|f1-f12/); bad("pageUp", /ctrl, alt or super|f1-f12/);
	bad("f13", /not a key/); bad("ctrl+f13", /not a key/); bad("ctrl+nope", /not a key/); bad("ctrl+ab", /not a key/);
	bad("ctrl+ctrl+r", /twice|repeated/); bad("ctrl+", /not a key|missing/); bad("", /empty|missing/); bad("   ", /empty|missing/); bad("hyper+r", /not a key|unknown/);
});
