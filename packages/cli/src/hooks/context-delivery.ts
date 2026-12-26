/** Session delivery receipts contain hashes and lesson ids only, never document or prompt text. */
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cacheDir } from "./context-cache";
import { isObject, type JsonObject } from "./hook-json";

export interface ContextDelivery {
	focus?: string;
	preferences?: string;
	staleRequests?: string;
}

export function contextHash(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function path(env: NodeJS.ProcessEnv, session: string): string {
	return join(
		cacheDir(env),
		`delivery-${contextHash(session).slice(0, 32)}.json`,
	);
}

export function readDelivery(
	env: NodeJS.ProcessEnv,
	session: string,
	scope: string,
): ContextDelivery {
	try {
		const saved: unknown = JSON.parse(readFileSync(path(env, session), "utf8"));
		if (!isObject(saved) || saved.scope !== scope) return {};
		return Object.fromEntries(
			["focus", "preferences", "staleRequests"].flatMap((key) =>
				typeof saved[key] === "string" && /^[a-f0-9]{64}$/.test(saved[key])
					? [[key, saved[key]]]
					: [],
			),
		);
	} catch {
		return {};
	}
}

export function writeDelivery(
	env: NodeJS.ProcessEnv,
	session: string,
	scope: string,
	hashes: ContextDelivery,
): void {
	try {
		mkdirSync(cacheDir(env), { recursive: true, mode: 0o700 });
		const destination = path(env, session);
		const temporary = `${destination}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify({ scope, ...hashes }), {
			mode: 0o600,
		});
		renameSync(temporary, destination);
	} catch {}
}

/** Clear/compact removes model context even if the host retains the chat id. */
export function clearDelivery(env: NodeJS.ProcessEnv, session: string): void {
	try {
		rmSync(path(env, session), { force: true });
		rmSync(shownPath(env, session), { force: true });
	} catch {}
}

/** One list per chat, whichever hook, credential or project showed the lesson. */
function shownPath(env: NodeJS.ProcessEnv, session: string): string {
	return join(cacheDir(env), `shown-${contextHash(session).slice(0, 32)}.txt`);
}

/** Ids of the lessons already in this session's context. */
export function readShownLessons(
	env: NodeJS.ProcessEnv,
	session: string,
): string[] {
	try {
		return readFileSync(shownPath(env, session), "utf8")
			.split("\n")
			.flatMap((line) => line.split(" ")[0] || []);
	} catch {
		return [];
	}
}

/**
 * Records lessons as shown and returns those this call was first to record.
 * Tool calls run side by side, each with its own hook process: every one
 * appends its claim in one write, and the first line for a lesson wins.
 */
export function claimLessons(
	env: NodeJS.ProcessEnv,
	session: string,
	ids: string[],
): string[] {
	if (!ids.length) return [];
	const claim = randomUUID();
	try {
		mkdirSync(cacheDir(env), { recursive: true, mode: 0o700 });
		const file = shownPath(env, session);
		appendFileSync(file, ids.map((id) => `${id} ${claim}\n`).join(""), {
			mode: 0o600,
		});
		const lines = readFileSync(file, "utf8").split("\n");
		return ids.filter(
			(id) =>
				lines.find((line) => line.startsWith(`${id} `)) === `${id} ${claim}`,
		);
	} catch {
		// Without a record nothing can stop a repeat, so show nothing.
		return [];
	}
}

export function deliveryHashes(data: JsonObject): ContextDelivery {
	const hashes: ContextDelivery = {};
	if (isObject(data.preferences) && data.preferences.unavailable !== true)
		hashes.preferences = contextHash(data.preferences);
	if (isObject(data.requests) && Array.isArray(data.requests.data)) {
		const stale = data.requests.data
			.filter((row: JsonObject) => row.status === "dropped_risk")
			.map((row: JsonObject) => row.id)
			.sort();
		if (stale.length) hashes.staleRequests = contextHash(stale);
	}
	return hashes;
}
