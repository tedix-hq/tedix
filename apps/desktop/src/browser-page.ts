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
		/** Password fields seen so far: a page can show one as ordinary text. */
		passwords?: WeakSet<Element>;
	};
	const passwords = (state.passwords ??= new WeakSet());
	for (const node of document.querySelectorAll("input[type=password]"))
		passwords.add(node);
	/** Whether a field takes a password, a one-time code or card details. */
	function secret(node: HTMLInputElement | HTMLTextAreaElement) {
		const words = [
			node.name,
			node.id,
			node.placeholder,
			node.getAttribute("autocomplete"),
			node.getAttribute("aria-label"),
			...(node.getAttribute("aria-labelledby") ?? "")
				.split(/\s+/)
				.map((id) => id && document.getElementById(id)?.textContent),
			...Array.from(node.labels ?? [], (label) => label.textContent),
		]
			.join(" ")
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.replace(/[\s_.:-]+/g, " ")
			.toLowerCase();
		const short = node.maxLength > 0 && node.maxLength <= 10;
		return (
			passwords.has(node) ||
			node.maxLength === 1 ||
			getComputedStyle(node).getPropertyValue("-webkit-text-security") !==
				"none" ||
			/passw|passphrase|passcode|kennwort|one ?time|einmal|\bt?otp|\bpin\b|\btan\b|\b[2m]fa\b|two ?factor|\bcc (number|csc|exp|name|type|given|family|additional)|card ?number|kartennummer|\bcv[cv]|\bcsc\b/.test(
				words,
			) ||
			/(verif\w*|security|auth\w*|confirm\w*|log ?in|sign ?in|sms|access|backup|recovery|digit|enter( the| your)?) ?code|(sicherheits|bestätigungs|verifizierungs|anmelde|zugangs)-?code/.test(
				words,
			) ||
			(/code\b/.test(words) &&
				(short || node.inputMode === "numeric") &&
				!/zip|post|promo|coupon|discount|voucher|gift|country|area|dial/.test(
					words,
				))
		);
	}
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
		secret(node)
	)
		return "Request human control for this field";
	node.value = action.text;
	node.dispatchEvent(new Event("input", { bubbles: true }));
	node.dispatchEvent(new Event("change", { bubbles: true }));
	return "Typed";
}
