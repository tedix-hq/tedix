/**
 * Whether reloading the OS could lose something the person typed.
 *
 * It reflects the current state: an edited control that is still on the page
 * counts only while it holds content, so a chat composer emptied by a send is
 * clean, also after its page is left. An edited control that unmounted with
 * content stays unsaved: its draft may live on in React state. Embedded app frames (MCP widgets)
 * count only when they mark themselves dirty with `data-os-dirty="true"`.
 */
const editedControls = new WeakMap<Document, Set<Element>>();

/**
 * A dropdown keeps its choice in a hidden input that always has a value and
 * announces no change. Note each value when the person reaches for a control,
 * so only a choice that differs since then counts.
 */
const DROPDOWN_VALUES = 'input[aria-hidden="true"][tabindex="-1"]';
const untouchedChoices = new WeakMap<Element, string>();

/** Attribute an embedded frame sets to report unsaved state of its own. */
export const OS_FRAME_DIRTY_ATTRIBUTE = "data-os-dirty";
/** Marks a frame that holds no person-authored state unless it reports dirty. */
export const OS_FRAME_RELOAD_SAFE_ATTRIBUTE = "data-os-reload-safe";

/** The one toast that asks for a reload; the route error panel replaces it. */
export const OS_RELOAD_NOTICE_ID = "os-version-reload";

export function trackOsInput(doc: Document): () => void {
	const edited = new Set<Element>();
	editedControls.set(doc, edited);
	const markEdited = (event: Event) => {
		const target = event.target;
		if (target instanceof Element) edited.add(target);
	};
	const noteChoices = () => {
		for (const input of doc.querySelectorAll<HTMLInputElement>(DROPDOWN_VALUES))
			if (!untouchedChoices.has(input))
				untouchedChoices.set(input, input.value);
	};
	doc.addEventListener("pointerdown", noteChoices, true);
	doc.addEventListener("focusin", noteChoices, true);
	doc.addEventListener("input", markEdited, true);
	doc.addEventListener("change", markEdited, true);
	return () => {
		doc.removeEventListener("pointerdown", noteChoices, true);
		doc.removeEventListener("focusin", noteChoices, true);
		doc.removeEventListener("input", markEdited, true);
		doc.removeEventListener("change", markEdited, true);
		editedControls.delete(doc);
	};
}

function holdsInput(element: Element): boolean {
	if (element instanceof HTMLInputElement) {
		if (element.readOnly || element.disabled) return false;
		// A search word filters what is shown; losing it loses no work.
		if (
			["hidden", "button", "submit", "reset", "search"].includes(element.type)
		)
			return false;
		if (["checkbox", "radio"].includes(element.type))
			return element.checked !== element.defaultChecked;
		if (element.matches(DROPDOWN_VALUES))
			return (
				untouchedChoices.has(element) &&
				untouchedChoices.get(element) !== element.value
			);
		return element.value !== "";
	}
	if (element instanceof HTMLTextAreaElement)
		return !element.readOnly && !element.disabled && element.value !== "";
	if (element instanceof HTMLSelectElement)
		return Array.from(element.options).some(
			(option) => option.selected !== option.defaultSelected,
		);
	if (element instanceof HTMLIFrameElement)
		return (
			!element.hasAttribute(OS_FRAME_RELOAD_SAFE_ATTRIBUTE) ||
			element.getAttribute(OS_FRAME_DIRTY_ATTRIBUTE) === "true"
		);
	// The formatted message box says what it holds, like a textarea.
	if (element.matches("[data-workspace-chat-input]") && "value" in element)
		return element.value !== "" && element.ariaReadOnly !== "true";
	return Boolean(element.textContent?.trim());
}

export function hasUnsavedOsInput(doc: Document): boolean {
	for (const element of editedControls.get(doc) ?? []) {
		const control =
			element.closest("[contenteditable=true]") ?? (element as Element);
		if (holdsInput(control)) return true;
	}
	// Include restored controlled inputs and rich editors before their first edit.
	for (const element of doc.querySelectorAll(
		"input, textarea, [contenteditable=true], iframe",
	))
		if (holdsInput(element)) return true;
	return false;
}

/**
 * How long after `beforeunload` or `pagehide` a failed fetch or lazy import is
 * blamed on the departure. Browsers abort the page's in-flight requests as
 * soon as a document navigation starts, so those promises reject within
 * moments while the old page is still running.
 */
const OS_DEPARTURE_WINDOW_MS = 5_000;

const departures = new WeakMap<Document, number>();

/** Record when the person starts leaving the page for another document. */
export function trackOsDeparture(win: Window): () => void {
	const doc = win.document;
	const markLeaving = () => departures.set(doc, performance.now());
	const clearLeaving = () => departures.delete(doc);
	win.addEventListener("beforeunload", markLeaving);
	win.addEventListener("pagehide", markLeaving);
	win.addEventListener("pageshow", clearLeaving);
	return () => {
		win.removeEventListener("beforeunload", markLeaving);
		win.removeEventListener("pagehide", markLeaving);
		win.removeEventListener("pageshow", clearLeaving);
		departures.delete(doc);
	};
}

/**
 * Whether the page is on its way to another document. The window is bounded
 * because a navigation can end without leaving (a download, a refused prompt).
 */
export function isOsDocumentLeaving(
	doc: Document,
	now = performance.now(),
): boolean {
	const startedAt = departures.get(doc);
	return startedAt !== undefined && now - startedAt < OS_DEPARTURE_WINDOW_MS;
}
