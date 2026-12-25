import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { OfficeObservationSchema } from "@tedix/api-contract/schemas/office-activity";
import { MachineNameSchema } from "@tedix/api-contract/schemas/machines";
import { selfCommand, looksLikeUuid } from "../shared";
import {
	loadConfig,
	rotatedLog,
	statusDir,
	statusLog,
} from "./agent-status-files";
import { LABEL_LIMIT } from "./agent-status-session";
import { oneLine, SUMMARY_LIMIT } from "./agent-status-text";
import type { JsonObject } from "./hook-json";

export const SUBTITLES: Record<string, string> = {
	needs_you: "Needs you",
	error: "Error",
};

export const SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
const STATES = new Set(["working", "needs_you", "done", "error", "ended"]);
const HARNESSES = new Set([
	"claude-code",
	"codex",
	"cursor",
	"antigravity",
	"devin",
	"opencode",
]);

/** Options for detached children: a new process group with no stdin. */
export const DETACHED = { detached: true, stdin: "ignore" } as const;

/** Detached options; `env` replaces the host environment for that child. */
export type DetachedOptions = typeof DETACHED & { env?: NodeJS.ProcessEnv };

/** A JSON literal that is pure ASCII, safe inside generated source. */
export function asciiJson(value: unknown): string {
	return JSON.stringify(value).replace(
		/[\u007f-￿]/g,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

export function uuidField(key: string, value: unknown): Record<string, string> {
	return typeof value === "string" && looksLikeUuid(value)
		? { [key]: value }
		: {};
}

/** The `--input` JSON for one report; throws on an invalid payload. */
export function reportInput(payload: JsonObject): string {
	if (
		!HARNESSES.has(payload.harness) ||
		!STATES.has(payload.state) ||
		!SESSION_KEY.test(String(payload.sessionKey ?? ""))
	)
		throw new Error("invalid report payload");
	const fields = {
		harness: payload.harness,
		sessionKey: payload.sessionKey,
		state: payload.state,
		summary: oneLine(payload.summary || "", SUMMARY_LIMIT),
		label: oneLine(payload.label || "", LABEL_LIMIT),
		...(typeof payload.replacesSessionKey === "string" &&
		SESSION_KEY.test(payload.replacesSessionKey)
			? { replacesSessionKey: payload.replacesSessionKey }
			: {}),
		...uuidField("projectId", payload.projectId),
		...uuidField("workItemId", payload.workItemId),
		...(MachineNameSchema.safeParse(payload.machineName).success
			? { machineName: payload.machineName }
			: {}),
		...(payload.telemetry ? { telemetry: payload.telemetry } : {}),
		...(payload.observation
			? { observation: OfficeObservationSchema.parse(payload.observation) }
			: {}),
	};
	return asciiJson(fields);
}

export function detachedSpawner(env: NodeJS.ProcessEnv) {
	return (args: string[], options: DetachedOptions): void => {
		const [command, prefix] =
			args[0] === "tedix" ? selfCommand() : [args[0]!, [] as string[]];
		// Only what went wrong is kept: these commands print the whole session
		// they reported, which had grown this log to hundreds of megabytes.
		const output = openSync(rotatedLog(statusDir(env)), "a");
		try {
			const child = spawn(command, [...prefix, ...args.slice(1)], {
				env: { ...(options.env ?? env) },
				detached: options.detached,
				stdio: [options.stdin, "ignore", output],
			});
			child.on("error", (error: NodeJS.ErrnoException) => {
				statusLog(env, `detached spawn failed: ${error.code ?? error.name}`);
			});
			child.unref();
		} finally {
			closeSync(output);
		}
	};
}

export function notifyStatus(
	{
		env,
		start,
		platform,
		which,
	}: {
		env: NodeJS.ProcessEnv;
		start: (args: string[], options: DetachedOptions) => void;
		platform: NodeJS.Platform;
		which: (name: string) => string | undefined;
	},
	{
		state,
		summary,
		label,
		workItemId,
	}: { state: string; summary: string; label: string; workItemId?: string },
): void {
	try {
		let url: string | undefined;
		const origin = env.TEDIX_OS_URL || loadConfig(env).osUrl;
		if (typeof origin === "string") {
			try {
				const parsed = new URL(origin);
				if (
					parsed.protocol === "https:" &&
					!parsed.username &&
					!parsed.password
				)
					url = new URL(
						workItemId ? `/work/items/${workItemId}` : "/work",
						parsed.origin,
					).href;
			} catch {
				/* An invalid optional URL leaves the notification without an action. */
			}
		}
		if (platform === "darwin" && which("terminal-notifier"))
			start(
				[
					"terminal-notifier",
					"-message",
					/[{}\[\]]/.test(summary)
						? state === "needs_you"
							? "An agent session is waiting for your input."
							: "An agent session encountered an error."
						: summary || SUBTITLES[state]!,
					"-title",
					oneLine(`Tedix · ${label}`, LABEL_LIMIT + 10),
					...(url ? ["-open", url] : []),
					"-subtitle",
					SUBTITLES[state]!,
				],
				DETACHED,
			);
	} catch (error) {
		statusLog(env, `notify failed: ${(error as Error).name}`);
	}
}
