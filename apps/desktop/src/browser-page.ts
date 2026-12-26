import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";

// Runs in an isolated Chromium world. Keep references here so a page change
// cannot turn a stale target number into a click on a different element.
export function operatePage(
	action: BrowserAction,
	origin: string,
	epoch: number,
) {
	if (location.origin !== origin) return "Outside approved site";
	const state = globalThis as typeof globalThis & {
		targets?: Map<string, HTMLElement>;
		epoch?: number;
	};
	const visible = (node: HTMLElement) =>
		node.isConnected &&
		node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
		node.getClientRects().length > 0;
	if (action.action === "snapshot") {
		const targets = new Map<string, HTMLElement>();
		state.targets = targets;
		state.epoch = epoch;
		const controls = [];
		for (const node of Array.from(
			document.querySelectorAll<HTMLElement>(
				"button,a[href],input,textarea,[role=button]",
			),
		)) {
			if (
				!visible(node) ||
				node.matches(":disabled,input[type=password],input[type=file]")
			)
				continue;
			const target = crypto.randomUUID();
			targets.set(target, node);
			controls.push({
				target,
				kind: node.localName,
				label: (
					node.getAttribute("aria-label") ||
					node.getAttribute("placeholder") ||
					node.innerText ||
					""
				).slice(0, 100),
			});
			if (controls.length >= 60) break;
		}
		const snapshot = {
			origin,
			text: document.body.innerText.slice(0, 5000),
			controls,
		};
		while (JSON.stringify(snapshot).length > 19500 && controls.length)
			controls.pop();
		while (JSON.stringify(snapshot).length > 19500)
			snapshot.text = snapshot.text.slice(0, -500);
		return JSON.stringify(snapshot);
	}
	if (action.action !== "click" && action.action !== "type")
		return "Unsupported action";
	const node = state.targets?.get(action.target);
	if (
		state.epoch !== epoch ||
		!node ||
		!visible(node) ||
		node.matches(":disabled,input[type=password],input[type=file]")
	)
		return "Take a fresh snapshot";
	state.targets?.clear();
	node.scrollIntoView({ block: "center" });
	if (action.action === "click") {
		node.click();
		return "Clicked";
	}
	if (
		!(
			node instanceof HTMLTextAreaElement ||
			(node instanceof HTMLInputElement &&
				["email", "text", "url", "search", "tel"].includes(node.type))
		) ||
		node.readOnly ||
		/password|one-time-code|cc-/.test(node.autocomplete)
	)
		return "Request human control for this field";
	node.value = action.text;
	node.dispatchEvent(new Event("input", { bubbles: true }));
	node.dispatchEvent(new Event("change", { bubbles: true }));
	return "Typed";
}
