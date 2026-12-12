/** Esc in a field or an editor belongs to it, not to the side panel. */
export function isTypingTarget(target: EventTarget | null): boolean {
	return (
		target instanceof HTMLElement &&
		(target.isContentEditable ||
			target.closest("input, textarea, select, .cm-editor") !== null)
	);
}

const OPEN_OVERLAY_SELECTOR =
	'[role="dialog"], [role="menu"], [role="listbox"]';

function isElementVisible(element: HTMLElement): boolean {
	if (
		!element.isConnected ||
		element.closest('[hidden], [inert], [aria-hidden="true"]') !== null
	)
		return false;
	const style = window.getComputedStyle(element);
	return style.display !== "none" && style.visibility !== "hidden";
}

export function hasOpenOverlay(): boolean {
	for (const overlay of document.querySelectorAll<HTMLElement>(
		OPEN_OVERLAY_SELECTOR,
	)) {
		if (isElementVisible(overlay)) return true;
	}
	return false;
}

export function shouldIgnoreEscapeShortcut(event: KeyboardEvent): boolean {
	return (
		event.key !== "Escape" ||
		event.defaultPrevented ||
		isTypingTarget(event.target) ||
		hasOpenOverlay()
	);
}

const FOCUSABLE_CONTROL_SELECTOR =
	'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isVisibleFocusableControl(
	element: HTMLElement,
	boundary: HTMLElement,
): boolean {
	if (
		!element.isConnected ||
		element.hasAttribute("disabled") ||
		element.getAttribute("aria-disabled") === "true" ||
		element.closest("[hidden], [inert]") !== null
	)
		return false;
	let current: HTMLElement | null = element;
	while (current) {
		const style = window.getComputedStyle(current);
		if (style.display === "none" || style.visibility === "hidden") return false;
		if (current === boundary) break;
		current = current.parentElement;
	}
	return true;
}

export function focusWorkspaceFocusModeControl(
	stageContent: HTMLElement | null,
	preferred: HTMLElement | null,
): boolean {
	if (!stageContent) return false;
	if (
		preferred &&
		stageContent.contains(preferred) &&
		preferred.matches(FOCUSABLE_CONTROL_SELECTOR) &&
		isVisibleFocusableControl(preferred, stageContent)
	) {
		preferred.focus();
		return document.activeElement === preferred;
	}
	const exitFocusButton = stageContent.querySelector<HTMLElement>(
		'button[aria-label="Exit focus"]',
	);
	if (
		exitFocusButton &&
		isVisibleFocusableControl(exitFocusButton, stageContent)
	) {
		exitFocusButton.focus();
		return document.activeElement === exitFocusButton;
	}
	for (const candidate of stageContent.querySelectorAll<HTMLElement>(
		FOCUSABLE_CONTROL_SELECTOR,
	)) {
		if (isVisibleFocusableControl(candidate, stageContent)) {
			candidate.focus();
			return document.activeElement === candidate;
		}
	}
	return false;
}
