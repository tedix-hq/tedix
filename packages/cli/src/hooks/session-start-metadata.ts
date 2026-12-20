import { createHash } from "node:crypto";
import {
	closeSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { claudeConfigDirectory } from "../claude-transcript";
import { unpinnedModelVersion } from "../external-agent-model-version";
import { harnessOf } from "./agent-status-session";
import { type JsonObject, isObject } from "./hook-json";

const OWNER_HOST_HARNESSES = new Set([
	"claude-code",
	"codex",
	"cursor",
	"antigravity",
	"opencode",
]);
const TUPLE_TOKEN = /^[A-Za-z0-9][\w.:/@+[\]-]*$/;
const SESSION_RECORD_LIMIT = 65_536;
const SESSION_RECORDS = 512;

export interface OwnerHostTuple {
	harness: string;
	externalSessionKey: string;
	harnessVersion: string;
	modelProvider: string;
	modelId: string;
	modelVersion: string;
}

function token(value: unknown, max: number): string | undefined {
	return typeof value === "string" &&
		value.length <= max &&
		TUPLE_TOKEN.test(value)
		? value
		: undefined;
}

/**
 * This chat's native host/model tuple, read only from the host itself: the
 * event's model, and the harness version and provider the host recorded.
 * Undefined when any part is unknown, so no session is opened on a guess.
 */
export function hostTuple(
	event: JsonObject,
	env: NodeJS.ProcessEnv,
	session: string,
	cwd: string,
): OwnerHostTuple | undefined {
	const harness = harnessOf(event, env);
	const modelId = token(event.model, 200);
	if (!OWNER_HOST_HARNESSES.has(harness) || !modelId) return undefined;
	let harnessVersion: string | undefined;
	let modelProvider: string | undefined;
	if (harness === "opencode") {
		harnessVersion = token(event.harness_version, 120);
		modelProvider = token(event.model_provider, 120);
	} else if (harness === "antigravity") {
		harnessVersion = token(event.harness_version, 120);
		modelProvider = "google";
	} else if (harness === "cursor") {
		harnessVersion = token(event.cursor_version, 120);
		modelProvider = "cursor";
	} else if (harness === "codex") {
		const meta = codexSessionMeta(event, session);
		harnessVersion = token(env.CODEX_VERSION, 120) ?? meta.cliVersion;
		modelProvider = meta.modelProvider;
	} else {
		harnessVersion = claudeSessionVersion(env, cwd, session);
		// The provider every native Claude Code model is served by (as lanes record).
		modelProvider = "anthropic";
	}
	if (!harnessVersion || !modelProvider) return undefined;
	const modelVersion = unpinnedModelVersion(harness, harnessVersion, modelId);
	// A session's tuple is immutable, so resuming this chat on another model or
	// harness release needs its own key; the same tuple reopens the same one.
	const tupleHash = createHash("sha256")
		.update(JSON.stringify([harnessVersion, modelId, modelVersion]))
		.digest("hex")
		.slice(0, 12);
	return {
		harness,
		// Its own key: `<harness>:<chat id>` belongs to this chat's machine
		// credential (`tedix agent start`), which a shared key would lock out.
		externalSessionKey: `${harness}:${session}:owner-host:${tupleHash}`,
		harnessVersion,
		modelProvider,
		modelId,
		modelVersion,
	};
}

/** The CLI version and model provider Codex wrote at the top of this chat's rollout. */
function codexSessionMeta(
	event: JsonObject,
	session: string,
): { cliVersion?: string; modelProvider?: string } {
	const transcript = event.transcript_path;
	if (
		typeof transcript !== "string" ||
		!isAbsolute(transcript) ||
		!basename(transcript).startsWith("rollout-") ||
		!basename(transcript).toLowerCase().includes(session)
	)
		return {};
	let head = "";
	try {
		const fd = openSync(transcript, "r");
		try {
			const buffer = Buffer.alloc(16_384);
			head = buffer
				.subarray(0, readSync(fd, buffer, 0, buffer.length, 0))
				.toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return {};
	}
	const first = head.split("\n", 1)[0] ?? "";
	if (!first.includes('"type":"session_meta"')) return {};
	// Only the fixed fields before the instructions text; never prompt content.
	const cut = first.indexOf('"base_instructions"');
	const meta = cut >= 0 ? first.slice(0, cut) : first;
	const field = (name: string) =>
		token(new RegExp(`"${name}":"([^"\\\\]{1,120})"`).exec(meta)?.[1], 120);
	return {
		cliVersion: field("cli_version"),
		modelProvider: field("model_provider"),
	};
}

/** The version Claude Code recorded for this session in its own session registry. */
function claudeSessionVersion(
	env: NodeJS.ProcessEnv,
	cwd: string,
	session: string,
): string | undefined {
	const directory = join(claudeConfigDirectory(env, cwd), "sessions");
	const versions = new Set<string>();
	try {
		const files = readdirSync(directory)
			.filter((name) => name.endsWith(".json"))
			.slice(0, SESSION_RECORDS);
		for (const name of files) {
			try {
				const path = join(directory, name);
				if (statSync(path).size > SESSION_RECORD_LIMIT) continue;
				const record: unknown = JSON.parse(readFileSync(path, "utf8"));
				if (
					isObject(record) &&
					typeof record.sessionId === "string" &&
					record.sessionId.toLowerCase() === session
				) {
					const version = token(record.version, 120);
					if (version) versions.add(version);
				}
			} catch {
				/* Skip an unreadable record. */
			}
		}
	} catch {
		return undefined;
	}
	// Two live processes disagreeing on this chat's version name no version.
	return versions.size === 1 ? [...versions][0] : undefined;
}

/** Only an ISO timestamp with an explicit zone can claim a lease state. */
export function leaseState(expiry: string, now: Date): string {
	if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(expiry))
		return "unknown";
	const time = Date.parse(expiry);
	if (Number.isNaN(time)) return "unknown";
	return time <= now.getTime() ? "expired" : "unexpired";
}
