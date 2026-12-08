// The hooks editor (`/claude-relay hooks edit` and the "Hooks" item of the settings menu): pick an event, pick or add one of its hooks,
// edit its line in Pi's editor and choose its window, all with Pi's own dialogs (`ctx.ui.select`, `ctx.ui.editor`). Every dialog can be
// cancelled and then nothing changes. A save goes through `Settings.setHooks` (persisted, applied at once) and shows what the hook would run. A change is an update of the hooks the file has at save
// time, the hook it targets found by its value (window and line), so hooks added to the file since it was loaded are kept.
import type { QuotaHook, QuotaWindow } from "./hooks.ts";
import type { Settings } from "./settings.ts";

/** The events whose hooks can be edited, with the variables each one offers; later events are one more entry here. */
export interface HookEvent {
	name: string;
	/** Shown after the event name when choosing it. */
	variables: { name: string; example: string }[];
	get(settings: Pick<Settings, "hooks">): QuotaHook[];
	/** Applies `update` to the hooks of the event as the file has them at save time; `update` returning undefined changes nothing. */
	update(settings: Pick<Settings, "setHooks">, update: (current: QuotaHook[]) => QuotaHook[] | undefined): boolean;
}
export const HOOK_EVENTS: readonly HookEvent[] = [
	{
		name: "quotaLimit",
		variables: [
			{ name: "{resetTime}", example: "14:00" },
			{ name: "{resetIn}", example: "+2h6m" },
			{ name: "{window}", example: "5h" },
			{ name: "{resetIso}", example: "2027-01-15T14:00:00.000Z" },
		],
		get: (settings) => settings.hooks().quotaLimit,
		update: (settings, update) => settings.setHooks(update),
	},
];

export interface HooksEditorUi {
	select?(title: string, options: string[]): Promise<string | undefined>;
	editor?(title: string, prefill?: string): Promise<string | undefined>;
	notify?(message: string, type?: "info" | "warning" | "error"): void;
}
export interface HooksEditorCtx { ui?: HooksEditorUi; hasUI?: boolean }

export interface HooksEditorDeps {
	settings: Pick<Settings, "hooks" | "setHooks">;
	/** The dry-run line of one hook (`createHooks().preview`). */
	preview(hook: QuotaHook): string;
	/** The settings file, named when the editor cannot open. */
	file: string;
}

/** The editor needs Pi's dialogs: `select` and `editor`, and not print/JSON mode (`hasUI` false). */
export function canEditHooks(ctx: HooksEditorCtx | undefined): boolean {
	return !!ctx && typeof ctx.ui?.select === "function" && typeof ctx.ui.editor === "function" && ctx.hasUI !== false;
}

const ADD = "+ Add hook";
const ACTIONS = ["Edit line", "Change window", "Delete hook"] as const;
const BOTH = "both (5h and 7d)";
const NEW_LINE = "/mox {resetIn} ";
const SAVE_FAILED = "Could not save the setting; it applies until Pi restarts.";
const VANISHED = (file: string) => `That hook is no longer in ${file} (it was changed or removed meanwhile). Nothing changed.`;
const INVALID = "Invalid hook line: it must be a Pi command starting with / followed by something (for example /mox {resetIn} continue). Nothing changed.";

const sameHook = (a: QuotaHook, b: QuotaHook) => a.window === b.window && a.run === b.run;
/** Where `hook` is in `current`: at `hint` when it still is there, else its first occurrence; -1 when it is gone. */
const locate = (current: QuotaHook[], hook: QuotaHook, hint: number) => (current[hint] && sameHook(current[hint], hook) ? hint : current.findIndex((h) => sameHook(h, hook)));
const windowText = (hook: QuotaHook) => hook.window ?? "both";
const hookText = (hook: QuotaHook) => `${windowText(hook)} · ${hook.run}`;
const eventText = (e: HookEvent) => `${e.name}: ${e.variables.map((v) => v.name).join(" ")}`;
const lineTitle = (e: HookEvent) => `${e.name} hook line: a Pi command, it must start with / — variables: ${e.variables.map((v) => `${v.name} = ${v.example}`).join(" · ")}`;

/** Runs the editor flow; never throws. Without dialogs it says how to edit the file by hand instead. */
export async function editHooks(ctx: HooksEditorCtx | undefined, d: HooksEditorDeps): Promise<void> {
	const say = (message: string, type: "info" | "warning") => { try { ctx?.ui?.notify?.(message, type); } catch { /* UI problems never break a command */ } };
	if (!canEditHooks(ctx)) {
		say(`Claude relay hooks editor needs Pi's interactive terminal UI. Edit "hooks.quotaLimit" in ${d.file} by hand (for example { "hooks": { "quotaLimit": [ { "window": "5h", "run": "/mox {resetIn} continue" } ] } }), then restart Pi or /reload.`, "warning");
		return;
	}
	const ui = ctx!.ui!;
	try {
		const event = await choose(ui, "Claude relay hooks: choose an event", HOOK_EVENTS, eventText);
		if (!event) return;
		const hooks = event.get(d.settings);
		const picked = await choose(ui, `${event.name} hooks: choose one to change, or add a new one`, [...hooks, ADD as const], (h, i) => (h === ADD ? ADD : `${i + 1}. ${hookText(h)}`));
		if (!picked) return;
		/** Applies `update` to the hooks in the file; undefined from it means the target hook vanished from the file. */
		const save = (update: (current: QuotaHook[]) => QuotaHook[] | undefined, saved?: QuotaHook) => {
			let vanished = false;
			const ok = event.update(d.settings, (current) => { const next = update(current); vanished = !next; return next; });
			if (!ok) return say(vanished ? VANISHED(d.file) : SAVE_FAILED, "warning");
			say(saved ? `Claude relay hook saved. Dry run (nothing is run): ${d.preview(saved)}` : `Claude relay hook deleted: ${event.name} (${windowText(picked as QuotaHook)}): ${(picked as QuotaHook).run}`, "info");
		};
		if (picked === ADD) {
			const run = await askLine(ui, event, NEW_LINE, say);
			if (run === undefined) return;
			const window = await askWindow(ui, `${event.name} hook window: when does it run?`);
			if (window === undefined) return;
			const hook: QuotaHook = window === "both" ? { run } : { window, run };
			return save((current) => [...current, hook], hook);
		}
		const hook = picked as QuotaHook;
		const index = hooks.indexOf(hook);
		const action = await choose(ui, `${event.name} hook ${index + 1}: ${hookText(hook)}`, ACTIONS, (a) => a);
		if (!action) return;
		const replace = (changed: QuotaHook) => (current: QuotaHook[]) => {
			const at = locate(current, hook, index);
			return at < 0 ? undefined : current.map((h, i) => (i === at ? changed : h));
		};
		if (action === "Delete hook") return save((current) => {
			const at = locate(current, hook, index);
			return at < 0 ? undefined : current.filter((_h, i) => i !== at);
		});
		if (action === "Edit line") {
			const run = await askLine(ui, event, hook.run, say);
			if (run === undefined) return;
			const changed: QuotaHook = hook.window ? { window: hook.window, run } : { run };
			return save(replace(changed), changed);
		}
		const window = await askWindow(ui, `${event.name} hook window (now ${windowText(hook)}): when does it run?`);
		if (window === undefined) return;
		const changed: QuotaHook = window === "both" ? { run: hook.run } : { window, run: hook.run };
		save(replace(changed), changed);
	} catch (error) {
		say(`Claude relay hooks editor failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
	}
}

/** Shows `items` in a select (numbered by their text); undefined when cancelled. */
async function choose<T>(ui: HooksEditorUi, title: string, items: readonly T[], text: (item: T, index: number) => string): Promise<T | undefined> {
	const options = items.map(text);
	const answer = await ui.select!(title, options);
	const index = answer === undefined ? -1 : options.indexOf(answer);
	return index < 0 ? undefined : items[index];
}

/** The line in Pi's editor: the trimmed text, or undefined when cancelled, empty or invalid (an invalid one warns). */
async function askLine(ui: HooksEditorUi, event: HookEvent, prefill: string, say: (m: string, t: "info" | "warning") => void): Promise<string | undefined> {
	const answer = await ui.editor!(lineTitle(event), prefill);
	const line = answer?.trim();
	if (!line) return undefined;
	if (!line.startsWith("/") || line.length < 2) { say(INVALID, "warning"); return undefined; }
	return line;
}

/** `both`, `5h` or `7d`; undefined when cancelled. */
async function askWindow(ui: HooksEditorUi, title: string): Promise<QuotaWindow | "both" | undefined> {
	const answer = await ui.select!(title, [BOTH, "5h", "7d"]);
	return answer === BOTH ? "both" : answer === "5h" || answer === "7d" ? answer : undefined;
}
