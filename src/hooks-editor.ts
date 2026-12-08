// The hooks editor (`/claude-relay hooks edit` and the "Hooks" item of the settings menu): pick an event, pick or add one of its hooks,
// edit its line in Pi's editor and choose its window, all with Pi's own dialogs (`ctx.ui.select`, `ctx.ui.editor`). Every dialog can be
// cancelled and then nothing changes. A save goes through `Settings.setHooks` (persisted, applied at once) and shows what the hook would run.
import type { QuotaHook, QuotaWindow } from "./hooks.ts";
import type { Settings } from "./settings.ts";

/** The events whose hooks can be edited, with the variables each one offers; later events are one more entry here. */
export interface HookEvent {
	name: string;
	/** Shown after the event name when choosing it. */
	variables: { name: string; example: string }[];
	get(settings: Pick<Settings, "hooks">): QuotaHook[];
	set(settings: Pick<Settings, "setHooks">, hooks: QuotaHook[]): boolean;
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
		set: (settings, hooks) => settings.setHooks(hooks),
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
const INVALID = "Invalid hook line: it must be a Pi command starting with / followed by something (for example /mox {resetIn} continue). Nothing changed.";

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
		const save = (next: QuotaHook[], saved?: QuotaHook) => {
			const ok = event.set(d.settings, next);
			if (!ok) return say(SAVE_FAILED, "warning");
			say(saved ? `Claude relay hook saved. Dry run (nothing is run): ${d.preview(saved)}` : `Claude relay hook deleted: ${event.name} (${windowText(picked as QuotaHook)}): ${(picked as QuotaHook).run}`, "info");
		};
		if (picked === ADD) {
			const run = await askLine(ui, event, NEW_LINE, say);
			if (run === undefined) return;
			const window = await askWindow(ui, `${event.name} hook window: when does it run?`);
			if (window === undefined) return;
			const hook: QuotaHook = window === "both" ? { run } : { window, run };
			return save([...hooks, hook], hook);
		}
		const hook = picked as QuotaHook;
		const index = hooks.indexOf(hook);
		const action = await choose(ui, `${event.name} hook ${index + 1}: ${hookText(hook)}`, ACTIONS, (a) => a);
		if (!action) return;
		const replace = (changed: QuotaHook) => hooks.map((h, i) => (i === index ? changed : h));
		if (action === "Delete hook") return save(hooks.filter((_h, i) => i !== index));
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
