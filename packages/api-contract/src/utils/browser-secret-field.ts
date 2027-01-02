// The classifier is serialized into Chromium by both Desktop and the Worker.
// These are the DOM properties it needs; the Worker has no DOM globals.
type Field = {
	localName: string;
	id: string;
	inputMode: string;
	type?: string;
	maxLength?: number;
	labels?: Iterable<{ textContent: string | null }> | null;
	getAttribute(name: string): string | null;
	ownerDocument: {
		getElementById(id: string): { textContent: string | null } | null;
	};
};
declare function getComputedStyle(node: Field): {
	getPropertyValue(name: string): string;
};

/** Runs in Chromium. Remember fields that briefly reveal a password as text. */
export function isSecretField(node: Field, passwords: WeakSet<object>) {
	const text =
		node.localName === "input" || node.localName === "textarea" ? node : null;
	const words = [
		node.getAttribute("name"),
		node.id,
		node.getAttribute("placeholder"),
		node.getAttribute("aria-placeholder"),
		node.getAttribute("autocomplete"),
		node.getAttribute("aria-label"),
		...(node.getAttribute("aria-labelledby") ?? "")
			.split(/\s+/)
			.map((id) => id && node.ownerDocument.getElementById(id)?.textContent),
		...Array.from(
			(node.localName === "select" ? node : text)?.labels ?? [],
			(label) => label.textContent,
		),
	]
		.join(" ")
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/[\s_.:-]+/g, " ")
		.toLowerCase();
	const length = text?.maxLength ?? -1;
	const short = length > 0 && length <= 10;
	const masked = getComputedStyle(node).getPropertyValue(
		"-webkit-text-security",
	);
	return (
		passwords.has(node) ||
		text?.type === "password" ||
		length === 1 ||
		(Boolean(masked) && masked !== "none") ||
		/passw|passphrase|passcode|\bpwd?\b|kennwort|one ?time|einmal|\bt?otp|\bpin\b|\btan\b|\b[2m]fa\b|two ?factor|\bcc (number|csc|exp|name|type|given|family|additional)|card ?number|kartennummer|\bcv[cv]\b|\bcsc\b/.test(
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
