import { randomBytes } from "node:crypto";
import {
	lstat,
	mkdir,
	readdir,
	realpath,
	rm,
	stat,
	symlink,
	utimes,
} from "node:fs/promises";
import { join } from "node:path";
import { endAttemptCheckout } from "./attempt-checkout";
import { machineWorktree } from "./lane-machine-worktree";

/** A checkout's workspace id: its Attempt's id, or a random one. */
export const LANE_WORKSPACE_ID = /^lane-[0-9a-f]{24}(?:[0-9a-f]{8})?$/;
const WORKSPACE_IDLE_MS = 24 * 60 * 60_000;

function workspaceRoot(configDir: string): string {
	return join(configDir, "machine-workspaces");
}

export async function adoptMachineWorkspace(
	configDir: string,
	checkout: string,
	id = `lane-${randomBytes(12).toString("hex")}`,
) {
	if (!LANE_WORKSPACE_ID.test(id)) throw new Error("Invalid lane workspace ID");
	const target = await realpath(checkout);
	const directory = join(workspaceRoot(configDir), id);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	if (!(await lstat(directory)).isDirectory())
		throw new Error("Lane workspace registration must be a directory");
	const repo = join(directory, "repo");
	try {
		await symlink(target, repo, "dir");
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code !== "EEXIST" ||
			!(await lstat(repo)).isSymbolicLink() ||
			(await realpath(repo)) !== target
		)
			throw error;
	}
	return id;
}

/** Remove only the registration for a checkout owned by a lane. */
export async function releaseMachineWorkspace(configDir: string, id: string) {
	const directory = join(workspaceRoot(configDir), id);
	if (
		!(
			await lstat(join(directory, "repo")).catch(() => undefined)
		)?.isSymbolicLink()
	)
		return false;
	await endAttemptCheckout(configDir, id);
	await rm(directory, { recursive: true, force: true });
	return true;
}

/**
 * The folder a workspace id resolves to, or a throw when its registration or
 * checkout is gone. A lane checks this before it starts a tedi turn: the turn
 * is not sent until the workspace it names can answer.
 */
export async function machineWorkspaceFolder(
	configDir: string,
	id: string,
): Promise<string> {
	const repo = join(workspaceRoot(configDir), id, "repo");
	if (!(await stat(repo).catch(() => undefined))?.isDirectory())
		throw new Error(
			`No open workspace ${id} on this machine; open one with open_workspace`,
		);
	return repo;
}

export function machineWorkspaceLifecycle(
	options: {
		configDir: string;
		checkout: string;
		mainCommit: () => Promise<string>;
	},
	env: NodeJS.ProcessEnv,
) {
	const root = workspaceRoot(options.configDir);
	const worktree = machineWorktree(options.checkout, options.mainCommit, env);

	async function folder(id: string): Promise<string> {
		const repo = await machineWorkspaceFolder(options.configDir, id);
		// The folder's time says when the workspace was last used.
		const now = new Date();
		await utimes(join(root, id), now, now).catch(() => {});
		return repo;
	}

	async function remove(id: string): Promise<string | undefined> {
		if (await releaseMachineWorkspace(options.configDir, id)) return;
		return worktree.remove(join(root, id), id);
	}

	async function removeIdle(): Promise<void> {
		for (const id of await readdir(root).catch(() => [] as string[])) {
			const used = await stat(join(root, id)).catch(() => undefined);
			if (used && Date.now() - used.mtimeMs > WORKSPACE_IDLE_MS)
				await remove(id).catch(() => {});
		}
	}

	return {
		folder,
		async open(name: string, base?: string) {
			await removeIdle();
			const commit = await worktree.baseCommit(base);
			const id = `${name}-${randomBytes(4).toString("hex")}`;
			await worktree.add(join(root, id), commit);
			return { id, commit };
		},
		async close(id: string): Promise<string | undefined> {
			await folder(id);
			return remove(id);
		},
	};
}
