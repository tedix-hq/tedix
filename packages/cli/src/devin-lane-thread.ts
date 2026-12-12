import { laneCommand } from "./lane-command";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import { laneChildEnv } from "./lane-child-env";
import { assertDevinProjectHooks } from "./devin-lane-security";
import { writeDevinLaneConfig } from "./devin-config";
import { AcpAgentAdapter } from "./acp-agent-adapter";
import { acpAgents } from "./acp-agents";
import { AgentUnavailable } from "./agent-unavailable";
import type { NativeModelCatalog } from "./lane-route-pool";

export function isDevinSessionBusy(error: unknown) {
	return /Session ['"][^'"\r\n]+['"] is already open in another process \(PID \d+\)/i.test(
		String(error),
	);
}

type DevinAvailability =
	| { available: true }
	| { available: false; reason: string };

export async function devinAvailability(
	executable = "devin",
	timeoutMs = 30_000,
): Promise<DevinAvailability> {
	// Non-TTY status checks can take over ten seconds even when signed in.
	const result = await laneCommand(executable, ["auth", "status"], {
		env: laneChildEnv(),
		encoding: "utf8",
		timeout: timeoutMs,
	});
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		return {
			available: false,
			reason:
				code === "ETIMEDOUT"
					? `Devin auth status probe timed out after ${timeoutMs} ms`
					: code === "ENOENT"
						? "Devin executable not found"
						: `Devin auth status probe failed (${code ?? "unknown error"})`,
		};
	}
	const output = result.stdout + result.stderr;
	if (/not (?:logged|authenticated)|logged out/i.test(output))
		return { available: false, reason: "Devin is logged out" };
	if (result.status !== 0)
		return {
			available: false,
			reason: `Devin auth status probe failed (${result.signal ? `signal ${result.signal}` : `exit ${result.status}`})`,
		};
	if (!/\blogged in\b|\bauthenticated\b/i.test(result.stdout))
		return {
			available: false,
			reason: "Devin auth status did not confirm a login",
		};
	return { available: true };
}

/**
 * The models `devin models list --format json` offers this account: every
 * variant id and family slug, all served by Devin.
 */
export function parseDevinModels(output: string): NativeModelCatalog {
	const value: unknown = JSON.parse(output);
	const families =
		value && typeof value === "object" && "families" in value
			? value.families
			: undefined;
	if (!Array.isArray(families)) return [];
	const models = new Set<string>();
	for (const family of families) {
		if (!family || typeof family !== "object") continue;
		if (typeof family.slug === "string" && family.slug) models.add(family.slug);
		for (const variant of Array.isArray(family.variants) ? family.variants : [])
			if (typeof variant?.model_uid === "string" && variant.model_uid)
				models.add(variant.model_uid);
	}
	return models.size ? [{ provider: "devin", models: [...models] }] : [];
}

/** Devin's own model list, or undefined when it cannot be read now. */
export async function devinModelCatalog(
	executable = "devin",
	timeoutMs = 30_000,
): Promise<NativeModelCatalog | undefined> {
	const result = await laneCommand(
		executable,
		["models", "list", "--format", "json"],
		{ env: laneChildEnv(), encoding: "utf8", timeout: timeoutMs },
	);
	if (result.error || result.status !== 0) return undefined;
	try {
		return parseDevinModels(result.stdout);
	} catch {
		return undefined;
	}
}

export async function devinSessionIds(
	cwd: string,
	executable = "devin",
	timeoutMs = 10_000,
): Promise<string[]> {
	const result = await laneCommand(executable, ["list", "--format", "json"], {
		cwd,
		env: laneChildEnv(),
		encoding: "utf8",
		timeout: timeoutMs,
	});
	if (result.error?.code === "ETIMEDOUT")
		throw new AgentUnavailable(
			"Devin session listing timed out; no model turn launched",
		);
	if (result.status !== 0) throw new Error("Devin session listing failed");
	const value = JSON.parse(result.stdout);
	const rows = Array.isArray(value) ? value : value.sessions;
	if (!Array.isArray(rows)) throw new Error("Unexpected Devin session listing");
	return rows.map((row) => {
		const id = row.id ?? row.sessionId ?? row.session_id;
		if (!isHostSessionId(id))
			throw new Error("Invalid Devin native session id");
		return id;
	});
}

/** Allocates and verifies persisted identity without sending a model turn. */
export async function createDevinLaneThread(
	cwd: string,
	executable = "devin",
	model?: string,
	timeoutMs = 30_000,
	resume?: string,
) {
	await assertDevinProjectHooks(cwd);
	const release = await laneCommand(executable, ["--version"], {
		cwd,
		env: laneChildEnv(),
		encoding: "utf8",
		timeout: timeoutMs,
	});
	if (release.error?.code === "ETIMEDOUT")
		throw new AgentUnavailable(
			"Devin CLI version timed out; no model turn launched",
		);
	const version = release.stdout
		?.trim()
		.match(/^devin (\d+\.\d+\.\d+\S*)\b/)?.[1];
	if (release.status !== 0 || !version)
		throw new Error("Devin CLI version unavailable; no model turn launched");
	const configHome = mkdtempSync(join(tmpdir(), "tedix-devin-metadata-"));
	const adapter = new AcpAgentAdapter(
		{
			...acpAgents.devin,
			command: executable,
			args: ["acp", ...(!resume && model ? ["--model", model] : [])],
			env: { XDG_CONFIG_HOME: configHome },
		},
		{ setupTimeoutMs: timeoutMs },
	);
	try {
		await writeDevinLaneConfig(join(configHome, "devin/config.json"), cwd);
		const session = await adapter.openSession({
			cwd,
			model: resume ? undefined : model,
			settings: {},
			...(resume
				? {
						resume: {
							version: 1 as const,
							sessionId: resume,
							cwd,
							settings: {},
						},
					}
				: {}),
		});
		const nativeModel = session.snapshot().model;
		if (
			(
				adapter.metadata(session).capabilities?._meta as
					| Record<string, unknown>
					| undefined
			)?.["cognition.ai/persistOnCreate"] !== true
		)
			throw new Error(
				"Devin cannot persist before admission; no model turn launched",
			);
		if (
			!nativeModel ||
			["opus", "sonnet", "swe", "codex", "gemini"].includes(nativeModel)
		)
			throw new Error(
				"Devin did not expose a native session, CLI version and resolved model; no model turn launched",
			);
		const id = session.snapshot().sessionId;
		if (
			!(
				await devinSessionIds(cwd, executable, Math.min(timeoutMs, 10_000))
			).includes(id)
		)
			throw new Error(
				"Devin ACP session is not persisted in this worktree; no model turn launched",
			);
		return {
			thread: { id, cliVersion: version },
			model: nativeModel,
			modelProvider: "devin",
		};
	} finally {
		await adapter.shutdown();
		rmSync(configHome, { recursive: true, force: true });
	}
}
