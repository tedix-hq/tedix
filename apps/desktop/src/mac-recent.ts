/**
 * The last requests a person ran with Control Mac, kept in a file on this Mac
 * so that one can be run again. Nothing here starts a task.
 */
import { readFileSync, writeFileSync } from "node:fs";

const KEPT = 5;

function read(file: string): Record<string, string[]> {
	try {
		const saved = JSON.parse(readFileSync(file, "utf8"));
		return saved && typeof saved === "object" ? saved : {};
	} catch {
		return {};
	}
}

export function recentRequests(file: string, person: string): string[] {
	const list = read(file)[person];
	return Array.isArray(list)
		? list.filter((text) => typeof text === "string").slice(0, KEPT)
		: [];
}

function write(file: string, person: string, list: string[]) {
	writeFileSync(file, JSON.stringify({ ...read(file), [person]: list }), {
		mode: 0o600,
	});
}

export function clearRecentRequests(file: string, person: string) {
	write(file, person, []);
}

/**
 * Puts a finished request first. Text that a task typed into a private field
 * is never kept: neither this request, nor an earlier one that holds it.
 * Without `text`, only the earlier ones are removed.
 */
export function rememberRequest(
	file: string,
	person: string,
	text: string,
	keep: boolean,
	secrets: string[],
) {
	const request = text.trim();
	const hidden = secrets
		.map((secret) => secret.trim().toLowerCase())
		.filter(Boolean);
	if (!secrets.length && !(keep && request)) return;
	const before = recentRequests(file, person);
	const rest = before.filter(
		(old) =>
			old !== request &&
			!hidden.some((secret) => old.toLowerCase().includes(secret)),
	);
	const next =
		keep && request && !secrets.length
			? [request, ...rest].slice(0, KEPT)
			: rest;
	write(file, person, next);
}
