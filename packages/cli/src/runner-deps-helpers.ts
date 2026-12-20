import type { LaneExecutionSettings } from "@tedix/api-contract/schemas/runner-routing";
import { existsSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { agentTraits } from "./agent-traits";
import { readWorkspaceCredentials } from "./credential-store";
import { fileGatewayCooldown } from "./gateway-cooldown";
import { laneAgentExecutable, prepareLaneAgent } from "./lane-agent";
import { tedixConfigDir } from "./lane-retention-config";
import type { LocalExecutor } from "./lane-routing";
import { diskUsageYielding, type StorageBlocks } from "./storage-blocks";

/** When the shared cooldown for this workspace's gateway ends (0: none). */
export function gatewayCooldownUntil(workspace: string | undefined): number {
	const url = workspace ? readWorkspaceCredentials(workspace)?.mcpUrl : null;
	return url ? fileGatewayCooldown().read(url) : 0;
}

export function hasRepository(folder: string): boolean {
	return existsSync(join(folder, ".git")) || existsSync(join(folder, "HEAD"));
}

export function sourceFolders(env: NodeJS.ProcessEnv): string[] {
	const root = join(tedixConfigDir(env), "runner-repos");
	try {
		return readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map(({ name }) => join(root, name))
			.filter((folder) => existsSync(join(folder, ".git")))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export function prepareRunnerThread(
	cwd: string,
	executor: LocalExecutor,
	model?: string,
	resume?: string,
	env?: NodeJS.ProcessEnv,
	settings?: LaneExecutionSettings,
	wait?: (ms: number) => Promise<void>,
	agentSetup?: { executable?: string; timeoutMs?: number },
) {
	const binary = laneAgentExecutable(executor);
	if (binary)
		return prepareLaneAgent(
			executor,
			cwd,
			agentSetup?.executable ?? binary,
			model,
			resume,
			env,
			settings,
			{ wait, setupTimeoutMs: agentSetup?.timeoutMs },
		);
	const launch = agentTraits(executor).launch;
	if (!launch) throw new Error(`No native session preparation for ${executor}`);
	return launch.openThread({
		cwd,
		model,
		resume,
		executable: agentSetup?.executable,
		timeoutMs: agentSetup?.timeoutMs,
	});
}

export async function directoryBytes(path: string, seen?: StorageBlocks) {
	return (await diskUsageYielding(path, seen)).bytes;
}

export function freeDiskBytes(path: string): number {
	const stats = statfsSync(path);
	return Number(stats.bavail) * Number(stats.bsize);
}
