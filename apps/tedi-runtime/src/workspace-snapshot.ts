import type { TediWorkspaceFs } from "./workspace-fs";

// Walks the live VFS into a deterministic file set for a git snapshot
// commit. Exclusions are structural, not advisory:
//   - `repo/`  — cloned third-party repos (own git history; snapshotting
//     them would balloon the Artifacts repo with foreign objects), and
//   - `.r2/`   — the read-only R2 identity mount (already durable in R2).
// Oversized files and unreadable paths are recorded as skips. If the file
// or directory budget leaves part of the tree unvisited, report truncation.

export interface WorkspaceSnapshotFile {
	path: string;
	content: string;
}

export interface WorkspaceSnapshotSkip {
	path: string;
	reason: "too-large" | "unreadable";
}

export interface WorkspaceSnapshotCollection {
	files: WorkspaceSnapshotFile[];
	skipped: WorkspaceSnapshotSkip[];
	truncated: boolean;
}

export const WORKSPACE_SNAPSHOT_EXCLUDED_ROOTS = ["repo", ".r2"] as const;
export const WORKSPACE_SNAPSHOT_MAX_FILES = 2_000;
const WORKSPACE_SNAPSHOT_MAX_DIRECTORIES = 2_000;
export const WORKSPACE_SNAPSHOT_MAX_FILE_CHARS = 400_000;

export async function collectWorkspaceSnapshotFiles(
	workspaceFs: Pick<TediWorkspaceFs, "readDir" | "readFile">,
	opts?: { maxFiles?: number; maxFileChars?: number; maxDirectories?: number },
): Promise<WorkspaceSnapshotCollection> {
	const maxFiles = opts?.maxFiles ?? WORKSPACE_SNAPSHOT_MAX_FILES;
	const maxFileChars = opts?.maxFileChars ?? WORKSPACE_SNAPSHOT_MAX_FILE_CHARS;
	const maxDirectories =
		opts?.maxDirectories ?? WORKSPACE_SNAPSHOT_MAX_DIRECTORIES;
	const files: WorkspaceSnapshotFile[] = [];
	const skipped: WorkspaceSnapshotSkip[] = [];
	const excluded = new Set<string>(WORKSPACE_SNAPSHOT_EXCLUDED_ROOTS);
	if (maxDirectories <= 0) return { files, skipped, truncated: true };

	// Keep visited paths in the BFS queue so its length counts all admitted
	// directories, including the root and any failed reads.
	const queue: string[] = [""];
	let truncated = false;
	for (const dir of queue) {
		let entries: Awaited<ReturnType<TediWorkspaceFs["readDir"]>>;
		try {
			entries = await workspaceFs.readDir(dir);
		} catch {
			skipped.push({ path: dir, reason: "unreadable" });
			continue;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const rel = dir ? `${dir}/${entry.name}` : entry.name;
			if (dir === "" && excluded.has(entry.name)) continue;
			if (entry.type === "symlink") continue;
			if (entry.type === "directory") {
				if (queue.length < maxDirectories) queue.push(rel);
				else truncated = true;
				continue;
			}
			if (files.length >= maxFiles) {
				return { files, skipped, truncated: true };
			}
			let content: string | null = null;
			try {
				content = await workspaceFs.readFile(rel);
			} catch {
				skipped.push({ path: rel, reason: "unreadable" });
				continue;
			}
			if (content === null) {
				skipped.push({ path: rel, reason: "unreadable" });
				continue;
			}
			if (content.length > maxFileChars) {
				skipped.push({ path: rel, reason: "too-large" });
				continue;
			}
			files.push({ path: rel, content });
		}
	}
	return { files, skipped, truncated };
}
