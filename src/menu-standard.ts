// Menu standard: "↑↓ move · Space previews · Enter saves". A package-independent wrapper around a pi-tui `SettingsList`-like list.
// Copy this file as it is to another package (no imports, no runtime pi-tui: the list and the key helpers are injected).
//
// What pi-tui's `SettingsList` does on its own (components/settings-list.js): Enter and Space both call `activateItem()`, which
// cycles a `values` item and calls `onChange` at once, or opens a `submenu` item. This wrapper changes that:
//
//   ↑↓ / page / mouse wheel   move (as the list does)
//   Space on a values item    shows the next value as a preview: NOT saved (`onSave` is not called); the row reads "<value> (Enter to save)"
//   Enter on a values item    saves the value shown (`onSave(id, value)`); with nothing pending it does nothing (it never cycles)
//   Enter on a submenu item   opens it, as the list does; Space on a submenu item does nothing
//   moving to another item    discards the pending value: the row shows the saved value again
//   Esc                       discards the pending value, then `onCancel()` (the list's own cancel); one Esc is enough
//   a submenu's own `done(value)` is a save made by the submenu: `onSave(id, value)` runs at once
//
// Integration: build the list inside `createList`, passing it the view items, `onChange` and `onCancel` you are given:
//   const menu = createStandardMenu({ items, createList: (v, onChange, onCancel) => new SettingsList(v, 15, theme, onChange, onCancel), onSave, onCancel, isEnter });
//   component = { render: (w) => menu.render(w), invalidate: () => menu.invalidate(), handleInput: (d) => menu.handleInput(d), handleMouse: (e) => menu.handleMouse(e) }
//
// Private state relied on: the list's `selectedIndex` (a TypeScript-private field of pi-tui's SettingsList, present at runtime in 1.8.0), read
// only to learn which item Enter/Space act on. When it is not a valid index (an integer within the items) the wrapper falls back to the stock behavior: every key goes to the
// list and every change it reports is saved at once (the old Enter-or-Space-cycles-and-saves), so a pi-tui change degrades, never breaks.

/** An item as `SettingsList` takes it. `currentValue` must be one of `values` for a values item. */
export interface StandardItem {
	id: string;
	label: string;
	description?: string;
	currentValue: string;
	values?: string[];
	submenu?: (currentValue: string, done: (selectedValue?: string, options?: any) => void) => any;
}

/** The part of a `SettingsList` the wrapper uses. */
export interface StandardList {
	capturesViewportInput?: boolean;
	render(width: number): readonly string[];
	invalidate(): void;
	handleInput?(data: string): void;
	handleMouse?(event: unknown): unknown;
	/** pi-tui's private selection index; optional, see the header. */
	selectedIndex?: unknown;
}

export interface StandardMenuOptions<I extends StandardItem = StandardItem> {
	/** The items; they are copied, the list works on the copies and `items` is never mutated. */
	items: I[];
	/** Builds the list (`new SettingsList(viewItems, maxVisible, theme, onChange, onCancel)`). */
	createList(viewItems: I[], onChange: (id: string, value: string) => void, onCancel: () => void): StandardList;
	/** Persists a value: called for Enter on a pending value, and for a value a submenu chose. Never for a preview. */
	onSave(id: string, value: string): void;
	/** The menu was cancelled (Esc): close it. Called after pending values were discarded. */
	onCancel(): void;
	/** Is `data` the Enter key? Pass `(d) => lib.matchesKey(d, "enter")` when pi-tui's `matchesKey` is available; the default is raw "\r" / "\n". */
	isEnter?(data: string): boolean;
	/** Is `data` the Space key? Default raw " " (the same test pi-tui's list uses). */
	isSpace?(data: string): boolean;
	/** Mark appended to a value that is not saved yet. Default " (Enter to save)". */
	pendingMark?: string;
	/** Replaces the list's own "enter/space to change · escape to cancel" hint line (it would say that Enter changes). Wrap with the theme's hint style. Omit to keep the list's hint. */
	hint?: string | ((text: string) => string);
}

export const PENDING_MARK = " (Enter to save)";
/** Text pi-tui's SettingsList puts in its own hint row ("enter/space to change · escape to cancel"); the row holding it is the one replaced by `hint`. If pi-tui rewords it, the list's hint simply stays. */
export const STOCK_HINT_MARKER = "to change";
export const STANDARD_HINT = "  ↑↓ move · space change · enter save or open · esc cancel";

export interface StandardMenu {
	readonly capturesViewportInput: boolean | undefined;
	render(width: number): string[];
	invalidate(): void;
	handleInput(data: string): void;
	handleMouse(event: unknown): unknown;
	/** The values shown but not saved yet, by item id (for tests and status lines). */
	pending(): Record<string, string>;
}

export function createStandardMenu<I extends StandardItem>(o: StandardMenuOptions<I>): StandardMenu {
	const isEnter = o.isEnter ?? ((d: string) => d === "\r" || d === "\n");
	const isSpace = o.isSpace ?? ((d: string) => d === " ");
	const mark = o.pendingMark ?? PENDING_MARK;
	const saved = new Map<string, string>();
	const pending = new Map<string, string>();
	let inSubmenu = false;
	// A list we cannot read the selection of runs stock: `selected()` is undefined and changes save at once.
	let list!: StandardList;
	/** The list's selection when it is a valid index into the items, else undefined (then the wrapper runs stock). */
	const selectedIndex = (): number | undefined => {
		const i = list?.selectedIndex;
		return typeof i === "number" && Number.isInteger(i) && i >= 0 && i < view.length ? i : undefined;
	};
	const known = () => selectedIndex() !== undefined;
	const selected = (): I | undefined => { const i = selectedIndex(); return i === undefined ? undefined : view[i]; };

	const view: I[] = o.items.map((item) => {
		saved.set(item.id, item.currentValue);
		const copy = { ...item };
		if (item.submenu) {
			copy.submenu = (current, done) => {
				inSubmenu = true;
				return item.submenu!(current, (value, options) => { inSubmenu = false; done(value, options); });
			};
		}
		return copy;
	});
	const byId = (id: string) => view.find((i) => i.id === id);
	const discard = (keep?: I) => {
		for (const id of [...pending.keys()]) {
			if (keep && keep.id === id) continue;
			const item = byId(id);
			if (item) item.currentValue = saved.get(id) ?? item.currentValue;
			pending.delete(id);
		}
	};
	const save = (id: string, value: string) => {
		saved.set(id, value);
		pending.delete(id);
		o.onSave(id, value);
	};
	/** After anything that may have moved the selection: a pending value of an item that is no longer selected is discarded. */
	const reconcile = () => { if (pending.size && known()) discard(selected()); };

	// The list reports a change when it activates a values item (Space/Enter it handled itself, a mouse click) or when a submenu chose a value.
	const onChange = (id: string, value: string) => {
		const item = byId(id);
		if (!known() || !item || item.submenu) { save(id, value); return; }
		if (value === saved.get(id)) pending.delete(id); else pending.set(id, value);
	};
	const onCancel = () => { discard(); o.onCancel(); };
	list = o.createList(view, onChange, onCancel);

	/**
	 * Runs `draw` with each pending item's `currentValue` set to "<value> (Enter to save)", then restores the plain values, even if `draw` throws.
	 * The list draws the row from `currentValue` and offers no other way to decorate it; the stored value must stay plain between renders
	 * because the list cycles by `values.indexOf(currentValue)`.
	 */
	const withPendingMarks = <T>(draw: () => T): T => {
		const restore: [I, string][] = [];
		for (const [id, value] of pending) { const item = byId(id); if (item) { restore.push([item, item.currentValue]); item.currentValue = value + mark; } }
		try { return draw(); } finally { for (const [item, value] of restore) item.currentValue = value; }
	};

	const hintLine = (): string | undefined => (o.hint === undefined ? undefined : typeof o.hint === "string" ? o.hint : o.hint(STANDARD_HINT));

	return {
		get capturesViewportInput() { return list.capturesViewportInput; },
		render(width) {
			const lines = withPendingMarks(() => [...list.render(width)]);
			const hint = hintLine();
			if (hint !== undefined) {
				for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes(STOCK_HINT_MARKER)) { lines[i] = hint; break; }
			}
			return lines;
		},
		invalidate() { list.invalidate(); },
		handleInput(data) {
			if (!inSubmenu && known()) {
				const item = selected();
				if (isSpace(data)) {
					if (item && !item.submenu && item.values && item.values.length > 0) {
						const shownNow = pending.get(item.id) ?? item.currentValue;
						const next = item.values[(item.values.indexOf(shownNow) + 1) % item.values.length];
						item.currentValue = next;
						onChange(item.id, next);
					}
					return;
				}
				if (isEnter(data)) {
					if (item?.submenu) { list.handleInput?.(data); return; }
					const value = item && pending.get(item.id);
					if (item && value !== undefined) save(item.id, value);
					return;
				}
			}
			list.handleInput?.(data);
			reconcile();
		},
		handleMouse(event) {
			const result = list.handleMouse?.(event);
			reconcile();
			return result;
		},
		pending: () => Object.fromEntries(pending),
	};
}
