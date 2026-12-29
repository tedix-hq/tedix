import { computer } from "./computer";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { storedLoginEnv } from "./cli-profiles";
import { harnessPath } from "./harness-target";
import type { ApiKeyProvider } from "./local-api-keys";
import type { FolderWorkspace } from "./local-folder-workspace";
import type { OpenRun } from "./local-tasks";
import type { LocalModelPreferences } from "./local-model-client";
import type { MacNotifications } from "./mac-notifications";
import { findTedix, run, toolPath } from "./shell";

/** What a step is doing or how its last run ended. */
export interface StepRun {
	working?: string;
	error?: string;
	/** The lines the step printed, for "Copy details". Never holds addresses or keys. */
	details?: string;
	done?: string;
	/** The sign-in address, to copy when the browser did not open. */
	address?: string;
	approval?: boolean;
	organization?: string;
}

interface Settings {
	pendingAppUpdate?: { version: string; reason: string };
	host?: string;
	lastOsPage?: string;
	organization?: string;
	repo?: string;
	organizationRepos?: Record<string, string>;
	pendingRunnerEnrollments?: string[];
	localModels?: LocalModelPreferences;
	/** The folder Tedix on this Mac works on. */
	localFolder?: string;
	/** Each chosen folder's workspace in the local Tedix. */
	localFolders?: Record<string, FolderWorkspace>;
	/** Task runs whose end is not saved yet. */
	localOpenRuns?: OpenRun[];
	/**
	 * The person chose Tedix on this Mac in the setup and has not signed in
	 * since: a start opens it and leaves Tedix Cloud alone.
	 */
	onThisMac?: boolean;
	appearance?: "system" | "light" | "dark";
	/** False when the person turned off notices about tasks on this Mac. */
	taskNotifications?: boolean | "attention";
	/** Whether the person let Tedix show Mac notifications; see mac-notifications.ts. */
	macNotifications?: MacNotifications;
	/** Keychain keys the person chose to keep on this Mac instead of moving them to the organization. */
	keysKeptOnThisMac?: ApiKeyProvider[];
}
const settingsFile = () => join(app.getPath("userData"), "settings.json");
export function settings(): Settings {
	try {
		const value: unknown = JSON.parse(readFileSync(settingsFile(), "utf8"));
		if (value === null || typeof value !== "object" || Array.isArray(value))
			return {};
		return value as Settings;
	} catch {
		return {};
	}
}
export function saveSettings(change: Settings): void {
	const path = settingsFile();
	const temp = `${path}.tmp`;
	writeFileSync(temp, JSON.stringify({ ...settings(), ...change }), {
		mode: 0o600,
	});
	chmodSync(temp, 0o600);
	renameSync(temp, path);
}

export const steps: Record<string, StepRun> = {};
export const stops: Record<string, () => void> = {};
/** Steps the person stopped; they end without an error. */
export const cancelled = new Set<string>();

export const working = () => Object.values(steps).some((ran) => ran.working);
export let changed: () => void = () => {};
export function onSetupChange(listener: () => void): void {
	changed = listener;
}

/** Output lines with addresses removed, so the log and copied details hold no sign-in links. */
export const safe = (line: string) =>
	line.replace(/https?:\/\/\S+/g, "(address)");

export function tedix(args: string[], options: Parameters<typeof run>[2] = {}) {
	const file = findTedix();
	if (!file)
		return Promise.resolve({
			ok: false,
			output: "The Tedix command-line tool is not installed.",
		});
	const path = args.includes("setup") ? harnessPath() : toolPath();
	return run(file, args, {
		cwd: homedir(),
		...options,
		env: {
			PATH: path,
			...storedLoginEnv,
			...options.env,
		},
	});
}

const monthlyCreditsUsedUp =
	/monthly_credit_limit_reached|this month's tedix credits are used up/i;

/** Waits for a command inside a step and pulls out the reason it failed. */
export async function must(
	command: Promise<{ ok: boolean; output: string }>,
): Promise<string> {
	const result = await command;
	if (result.ok) return result.output;
	const lines = safe(result.output)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const creditRefusal = lines.find((line) => monthlyCreditsUsedUp.test(line));
	const reason =
		creditRefusal ??
		lines.find((line) => /✘|failed|error|could not|timed out/i.test(line)) ??
		lines.at(-1);
	// Tedix's own messages are already one plain sentence with a next step:
	// show those as they are, and keep anything else behind Details.
	if (!creditRefusal && reason && plainSentence(reason))
		throw new Error(reason);
	throw new StepFailure(
		reason?.slice(0, 400) ?? "The command failed without a message.",
	);
}

/** A short sentence for people, not a log line, stack frame, path or code. */
export function plainSentence(line: string): boolean {
	return (
		line.length <= 300 &&
		/^[A-Z][^{}<>[\]|`=\\]*[.!?]$/.test(line) &&
		!/^\w*Error\b|:\/\/|(?:^|\s)[~.]?\/\w/.test(line)
	);
}

/**
 * A step that failed inside a command. People see one plain sentence and a
 * next click; the command's own line stays in the step's details.
 */
export class StepFailure extends Error {
	constructor(readonly detail: string) {
		super(plainFailure(detail));
	}
}

/** Why a command failed, in words a person can act on. */
export function plainFailure(detail: string): string {
	const why: [RegExp, string][] = [
		[
			monthlyCreditsUsedUp,
			"This month's Tedix credits are used up. An organization owner can add credits in Billing.",
		],
		[
			/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|getaddrinfo|fetch failed|network|offline/i,
			"Tedix could not reach the internet. Check your connection, then try again.",
		],
		[
			/EACCES|EPERM|permission denied|operation not permitted|not allowed/i,
			`Your ${computer} did not allow the change. Check that your ${computer} account can change this app's settings, then try again.`,
		],
		[
			/\b401\b|\b403\b|unauthori[sz]ed|forbidden|not signed in|sign in again|login required/i,
			"The sign-in was not accepted. Sign in again, then try again.",
		],
		[
			/timed? ?out|took too long/i,
			"This took too long and was stopped. Try again.",
		],
		[
			/ENOSPC|no space left/i,
			`Your ${computer} is out of disk space. Free some space, then try again.`,
		],
		[
			/ENOENT|command not found|no such file|not installed/i,
			"A program Tedix needs was not found. Update the app, then try again.",
		],
		[
			/EBUSY|locked|in use|another process/i,
			"Another program was changing the same settings. Wait a moment, then try again.",
		],
	];
	return (
		why.find(([pattern]) => pattern.test(detail))?.[1] ??
		"This did not finish. Try again; if it fails again, choose Get help in Settings."
	);
}
