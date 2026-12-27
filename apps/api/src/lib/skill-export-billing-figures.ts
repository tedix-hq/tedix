import { withoutRunFigures } from "@tedix/api-contract/utils/run-billing-figures";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const encoder = new TextEncoder();

/** Returns null for a binary export. Keeps the original bytes if no figures were found. */
export function exportWithoutBillingFigures(
	bytes: Uint8Array,
): Uint8Array | null {
	let text: string;
	try {
		text = utf8.decode(bytes);
	} catch {
		return null;
	}
	if (text.includes("\0")) return null;
	const filtered = withoutRunFigures(text);
	if (filtered === text) return bytes;
	const hasBom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
	return encoder.encode(hasBom ? "\uFEFF" + filtered : filtered);
}
