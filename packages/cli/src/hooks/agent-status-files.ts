import {
	appendFileSync,
	existsSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import {
	type AgentContextOptions,
	resolveAgentContext,
} from "../agent-context";
import {
	reportsSessions,
	sessionReportingProjects,
} from "../session-reporting";
import { PROFILE } from "./hook-identifiers";
import { isoSeconds } from "./hook-io";
import { isObject, type JsonObject } from "./hook-json";

const ORGANIZATION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TRUTHY = new Set(["1", "true", "yes"]);
const FALSY = new Set(["0", "false", "no"]);
const LOG_LIMIT = 1024 * 1024;

/** A session without a status update for this long has ended without saying so. */
export const STATUS_ENDED_AFTER_MS = 12 * 60 * 60 * 1000;
/** Session files untouched this long are removed. */
export const STATUS_PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** True when the session reported `ended` or has not reported for 12 hours. */
export function statusEnded(
	record: JsonObject | undefined,
	now: number,
): boolean {
	if (!record) return true;
	if (record.state === "ended") return true;
	const at =
		typeof record.updatedAt === "string" ? Date.parse(record.updatedAt) : NaN;
	return Number.isNaN(at) || now - at > STATUS_ENDED_AFTER_MS;
}

/**
 * Remove per-session status files and markers untouched for 7 days, so
 * sessions that ended without a final status do not accumulate. Best effort;
 * returns the number removed.
 */
export function pruneStatusFiles(env: NodeJS.ProcessEnv, now: number): number {
	const directory = statusDir(env);
	let removed = 0;
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return 0;
	}
	for (const name of names) {
		if (!/^(claude-code|codex|cursor|antigravity|devin|opencode)-/.test(name))
			continue;
		const path = join(directory, name);
		try {
			if (now - statSync(path).mtimeMs <= STATUS_PRUNE_AFTER_MS) continue;
			rmSync(path, { force: true });
			removed += 1;
		} catch {
			// Removed concurrently or unreadable: skip.
		}
	}
	return removed;
}

export function baseDir(env: NodeJS.ProcessEnv): string {
	return env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
}

export function statusDir(env: NodeJS.ProcessEnv): string {
	return join(baseDir(env), "agent-status");
}

/**
 * The lane reports its own session. The checkout path identifies it when
 * the host starts the agent without the lane's environment variables.
 */
export function laneSession(env: NodeJS.ProcessEnv, cwd: string): boolean {
	if (env.TEDIX_LANE_ID || env.TEDIX_LANE_LOG) return true;
	const [dispatcher, runs, run] = relative(
		join(baseDir(env), "dispatchers"),
		cwd,
	).split(sep);
	return dispatcher !== ".." && runs === "runs" && Boolean(run);
}

/** The log's path, after moving a full log aside. One older log is kept. */
export function rotatedLog(directory: string): string {
	const path = join(directory, "report.log");
	if (existsSync(path) && statSync(path).size > LOG_LIMIT)
		renameSync(path, join(directory, "report.log.1"));
	return path;
}

export function statusLog(env: NodeJS.ProcessEnv, message: string): void {
	try {
		const directory = statusDir(env);
		if (!existsSync(directory)) return;
		appendFileSync(
			rotatedLog(directory),
			`${isoSeconds(new Date(), true)} ${message}\n`,
		);
	} catch {
		// Logging is best effort.
	}
}

export function loadConfig(env: NodeJS.ProcessEnv): JsonObject {
	try {
		const value: unknown = JSON.parse(
			readFileSync(join(baseDir(env), "agent-status.json"), "utf8"),
		);
		return isObject(value) ? value : {};
	} catch {
		return {};
	}
}

/** Profile, organization and notify when the owner opted in, else undefined. */
export function statusSettings(
	env: NodeJS.ProcessEnv,
	context?: Pick<AgentContextOptions, "cwd" | "sessionId"> & {
		/** The coding tool the session runs in, when the caller knows it. */
		harness?: string;
	},
): { profile?: string; organization?: string; notify: boolean } | undefined {
	const config = loadConfig(env);
	const toggle = (env.TEDIX_AGENT_STATUS ?? "").trim().toLowerCase();
	if (FALSY.has(toggle)) return undefined;
	if (config.sessionReporting !== undefined) {
		if (!context) return undefined;
		const { harness, ...where } = context;
		const options = {
			...where,
			env,
			configDir: baseDir(env),
			allowDefault: true,
		};
		const binding = resolveAgentContext(options);
		if (
			binding.status !== "bound" ||
			!binding.workspace ||
			!binding.org ||
			!binding.mcpUrl
		)
			return undefined;
		const projects = sessionReportingProjects(
			{
				workspace: binding.workspace,
				org: binding.org,
				mcpUrl: binding.mcpUrl,
			},
			options,
		);
		if (projects) {
			if (
				binding.decisionCapture !== true ||
				!reportsSessions(projects, binding.projectId, harness)
			)
				return undefined;
			return {
				profile: binding.workspace,
				organization: binding.org,
				notify: config.notify !== false,
			};
		}
	}
	if (!TRUTHY.has(toggle) && config.enabled !== true) {
		if (!context || config.enabled === false) return undefined;
		const binding = resolveAgentContext({
			...context,
			env,
			configDir: baseDir(env),
			allowDefault: true,
		});
		if (
			binding.status !== "bound" ||
			binding.decisionCapture !== true ||
			!binding.workspace ||
			!PROFILE.test(binding.workspace) ||
			!binding.org ||
			!ORGANIZATION.test(binding.org)
		)
			return undefined;
		return {
			profile: binding.workspace,
			organization: binding.org,
			notify: false,
		};
	}
	const profile = env.TEDIX_AGENT_STATUS_PROFILE || config.profile;
	// A Connect profile spans organizations; without one it reports to its default.
	const organization =
		env.TEDIX_AGENT_STATUS_ORGANIZATION || config.organization;
	return {
		...(typeof profile === "string" && PROFILE.test(profile)
			? { profile }
			: {}),
		...(typeof organization === "string" && ORGANIZATION.test(organization)
			? { organization }
			: {}),
		notify: config.notify !== false,
	};
}
