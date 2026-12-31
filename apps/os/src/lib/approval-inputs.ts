import { isRecord } from "@tedix/api-contract/utils/is-record";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";

/** One input of a requested action, in full, under a readable label. */
export type ApprovalInput = { key: string; label: string; value: string };

const IDENTIFIER = /(?:^|_)(?:id|ids)$|Id$|Ids$|^organization|^fingerprint$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** People read who gets it, then what it is about; the rest keeps its order. */
const FIRST = [
	"to",
	"recipient",
	"recipients",
	"cc",
	"bcc",
	"channel",
	"subject",
	"title",
	"name",
];
const RECIPIENTS = ["to", "recipient", "recipients", "channel"];
const NAMES = ["subject", "title", "name", "filename"];
const NAME_MAX = 60;

function label(key: string): string {
	const words = key
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_\-.]+/g, " ")
		.trim()
		.toLowerCase();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

function plainValue(value: unknown): string | null {
	if (typeof value === "string") return value.trim() || null;
	if (typeof value === "number") return String(value);
	if (typeof value === "boolean") return value ? "Yes" : "No";
	if (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((item) => typeof item === "string" || typeof item === "number")
	)
		return value.join(", ");
	// Attachments and guests: name each one, so none goes unseen.
	if (Array.isArray(value)) {
		const names = value.map((item) =>
			isRecord(item)
				? [item.filename, item.name, item.title, item.email].find(
						(name) => typeof name === "string" && name.trim(),
					)
				: null,
		);
		if (names.length > 0 && names.every(Boolean)) return names.join(", ");
	}
	return null;
}

/**
 * The inputs of a requested action, uncut, so a person can read a whole
 * message before it is sent. `omitted` says that identifiers aside, some
 * inputs are too structured to list; the request's details hold them.
 */
export function approvalInputs(args: unknown): {
	inputs: ApprovalInput[];
	omitted: boolean;
} {
	const inputs: ApprovalInput[] = [];
	let omitted = false;
	if (!isRecord(args)) return { inputs, omitted };
	for (const [key, raw] of Object.entries(args)) {
		if (IDENTIFIER.test(key) || raw === null || raw === "") continue;
		const value = plainValue(raw);
		// A structured input holds more than the names listed for it.
		omitted ||=
			typeof raw === "object" &&
			Object.values(raw).some(
				(item) => typeof item === "object" || !Array.isArray(raw),
			);
		if (value === null) continue;
		if (UUID.test(value)) continue;
		inputs.push({
			key,
			label: sanitizeUntrustedText(label(key)),
			value: sanitizeUntrustedText(value),
		});
	}
	const rank = ({ key }: ApprovalInput) => {
		const at = FIRST.indexOf(key.toLowerCase());
		return at < 0 ? FIRST.length : at;
	};
	return { inputs: inputs.sort((a, b) => rank(a) - rank(b)), omitted };
}

/**
 * Who an action reaches, or what it is about, so two requests for the same
 * action read differently: `to jana@example.com and 2 more`, or `“Q1 review”`.
 */
export function approvalTarget(args: unknown): string | null {
	if (!isRecord(args)) return null;
	for (const key of RECIPIENTS) {
		const people = (plainValue(args[key]) ?? "")
			.split(/[,;]/)
			.map((part) => part.trim())
			.filter(Boolean);
		const first = people[0];
		// "to" can also be a date or a folder; name only an address or channel.
		if (!first || !/^[^\s@]+@[^\s@]+$|<[^<>\s]+@[^<>\s]+>$|^#\S+$/.test(first))
			continue;
		return `to ${sanitizeUntrustedText(first)}${
			people.length > 1 ? ` and ${people.length - 1} more` : ""
		}`;
	}
	for (const key of NAMES) {
		const value = args[key];
		if (typeof value !== "string" || !value.trim() || UUID.test(value.trim()))
			continue;
		const name = sanitizeUntrustedText(value).replace(/\s+/g, " ").trim();
		return `“${name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1).trimEnd()}…` : name}”`;
	}
	return null;
}
