import type {
	WorkspaceClient,
	Workspace as WorkspaceVfs,
} from "@cloudflare/computer";
import {
	VFS_ROOT,
	fromVfsPath,
	scopedSymlinkTarget,
	toVfsPath,
} from "./workspace-paths";

export const WORKSPACE_FILE_READ_MAX_BYTES = 8 * 1024 * 1024;

function isEnoent(err: unknown): boolean {
	const code = (err as { code?: string } | null)?.code;
	return (
		code === "ENOENT" ||
		(err instanceof Error && /ENOENT|no such file/i.test(err.message))
	);
}

async function drain(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value.byteLength) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				const error = Object.assign(
					new Error(`EFBIG: workspace file exceeds ${maxBytes} bytes`),
					{ code: "EFBIG" },
				);
				await reader.cancel(error).catch(() => {});
				throw error;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

type MkdirOptions = { recursive?: boolean };
type RmOptions = { recursive?: boolean; force?: boolean };

/**
 * Default `exclude` set for the workspace glob path. These are directories a
 * tedi workspace really grows — not a generic checkout's ignore file:
 *
 *   - `.git`         — a native clone writes a real `.git` object store into
 *                      the VFS (Computer's git resolves a repo by stat-ing
 *                      `/workspace/repo/.git`). It is by far the largest
 *                      directory in any checkout, it is read through the git
 *                      client rather than by path, and it is per-object, so
 *                      it dominates both the walk and the returned set.
 *   - `node_modules` — it does appear here: a workstation lease installs
 *                      into the same workspace the VFS syncs.
 *   - `npm-global`   — same lane, same reason.
 *
 * Deliberately NOT excluded:
 *   - `repo/`  — the tedi's own checkout is the point of most globs. The
 *     snapshot collector excludes it because foreign git objects must not
 *     enter the Artifacts repo; that is a write-side concern, not a read one.
 *   - `.r2/`   — the identity mount exists precisely so find/grep/read can
 *     see SOUL/IDENTITY/MEMORY without a bespoke fetch, and it is capped at
 *     seven entries, so it costs nothing to walk.
 *
 * Patterns are Computer's `find` dialect, matched whole against the path
 * relative to the searched directory. A leading globstar segment compiles to
 * an OPTIONAL leading path, so one entry prunes the name at the root and at
 * every depth; an excluded directory is never descended into.
 */
export const WORKSPACE_GLOB_DEFAULT_EXCLUDE: readonly string[] = [
	"**/.git",
	"**/node_modules",
	"**/npm-global",
];

export interface WorkspaceGlobOptions {
	/**
	 * Replaces `WORKSPACE_GLOB_DEFAULT_EXCLUDE` outright. Widen by spreading
	 * the default set; pass `[]` for a genuinely unfiltered walk, which is
	 * what a caller whose job is "find everything" must do explicitly rather
	 * than be filtered silently.
	 */
	exclude?: readonly string[];
}

type TediFileInfo = {
	path: string;
	name: string;
	type: "file" | "directory" | "symlink";
	mimeType: string;
	size: number;
	createdAt: number;
	updatedAt: number;
};

/** Pi and Code Mode use workspace-rooted paths and null-on-missing reads. */
export interface TediWorkspaceFs {
	readFile(path: string): Promise<string | null>;
	readFileBytes(path: string): Promise<Uint8Array | null>;
	writeFile(path: string, content: string): Promise<void>;
	writeFileStream(
		path: string,
		content: ReadableStream<Uint8Array>,
	): Promise<void>;
	writeFileBytes(path: string, data: Uint8Array | ArrayBuffer): Promise<void>;
	appendFile(path: string, content: string | Uint8Array): Promise<void>;
	exists(path: string): Promise<boolean>;
	stat(path: string): Promise<TediFileInfo | null>;
	lstat(path: string): Promise<TediFileInfo | null>;
	mkdir(path: string, options?: MkdirOptions): Promise<void>;
	readDir(
		dir?: string,
		opts?: { limit?: number; offset?: number },
	): Promise<TediFileInfo[]>;
	rm(path: string, options?: RmOptions): Promise<void>;
	cp(src: string, dest: string): Promise<void>;
	mv(src: string, dest: string): Promise<void>;
	symlink(target: string, linkPath: string): Promise<void>;
	readlink(path: string): Promise<string>;
	glob(
		pattern: string,
		options?: WorkspaceGlobOptions,
	): Promise<TediFileInfo[]>;
	deleteFile(path: string): Promise<boolean>;
	diffContent(path: string, newContent: string): Promise<string>;
}

/** Initialized Computer capability consumed by tools and Pi. */
export interface ComputerWorkspaceSurface {
	fs: Pick<
		WorkspaceClient["fs"],
		| "stat"
		| "lstat"
		| "readFile"
		| "writeFile"
		| "mkdir"
		| "rm"
		| "rename"
		| "find"
		| "grep"
		| "readdir"
		| "symlink"
		| "readlink"
	>;
	runtime: Pick<WorkspaceClient["runtime"], "exec">;
}

function toFileInfo(input: {
	path: string;
	name: string;
	isDirectory: boolean;
	isSymbolicLink?: boolean;
	size?: number;
	mtime?: number;
}): TediFileInfo {
	return {
		path: fromVfsPath(input.path),
		name: input.name,
		type: input.isDirectory
			? "directory"
			: input.isSymbolicLink
				? "symlink"
				: "file",
		mimeType: "application/octet-stream",
		size: input.size ?? 0,
		createdAt: input.mtime ?? 0,
		updatedAt: input.mtime ?? 0,
	};
}

/**
 * Adapt the VFS to the shared workspace surface: null-on-missing reads,
 * relative-path convention, `FileInfo` result shapes.
 */
export function adaptVfsToWorkspaceFs(
	ws: Pick<ComputerWorkspaceSurface, "fs">,
): TediWorkspaceFs {
	const fs = ws.fs;
	const statImpl = async (
		path: string,
		kind: "stat" | "lstat",
	): Promise<TediFileInfo | null> => {
		try {
			const s = await fs[kind](toVfsPath(path));
			return toFileInfo({
				path: toVfsPath(path),
				name: s.name || path.split("/").pop() || path,
				isDirectory: s.isDirectory,
				isSymbolicLink: s.isSymbolicLink,
				size: s.size,
				mtime: s.mtime,
			});
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}
	};
	return {
		async readFile(path: string): Promise<string | null> {
			try {
				return await fs.readFile(toVfsPath(path), "utf8");
			} catch (err) {
				if (isEnoent(err)) return null;
				throw err;
			}
		},
		async readFileBytes(path: string): Promise<Uint8Array | null> {
			try {
				const stream = await fs.readFile(toVfsPath(path));
				return await drain(stream, WORKSPACE_FILE_READ_MAX_BYTES);
			} catch (err) {
				if (isEnoent(err)) return null;
				throw err;
			}
		},
		async writeFile(path: string, content: string): Promise<void> {
			await ensureParentDir(fs, toVfsPath(path));
			await fs.writeFile(toVfsPath(path), content);
		},
		async writeFileStream(
			path: string,
			content: ReadableStream<Uint8Array>,
		): Promise<void> {
			await ensureParentDir(fs, toVfsPath(path));
			await fs.writeFile(toVfsPath(path), content);
		},
		async writeFileBytes(
			path: string,
			data: Uint8Array | ArrayBuffer,
		): Promise<void> {
			await ensureParentDir(fs, toVfsPath(path));
			const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
			await fs.writeFile(toVfsPath(path), bytes);
		},
		async appendFile(
			path: string,
			content: string | Uint8Array,
		): Promise<void> {
			const vfsPath = toVfsPath(path);
			const existing = await this.readFileBytes(path);
			const addition =
				typeof content === "string"
					? new TextEncoder().encode(content)
					: content;
			if (!existing) {
				await ensureParentDir(fs, vfsPath);
				await fs.writeFile(vfsPath, addition);
				return;
			}
			const merged = new Uint8Array(existing.byteLength + addition.byteLength);
			merged.set(existing, 0);
			merged.set(addition, existing.byteLength);
			await fs.writeFile(vfsPath, merged);
		},
		async exists(path: string): Promise<boolean> {
			return (await statImpl(path, "stat")) !== null;
		},
		async stat(path: string): Promise<TediFileInfo | null> {
			return statImpl(path, "stat");
		},
		async lstat(path: string): Promise<TediFileInfo | null> {
			return statImpl(path, "lstat");
		},
		async mkdir(path: string, options?: MkdirOptions): Promise<void> {
			await ensureVfsDirectory(fs, toVfsPath(path), options);
		},
		async readDir(
			dir?: string,
			opts?: { limit?: number; offset?: number },
		): Promise<TediFileInfo[]> {
			const vfsDir = toVfsPath(dir ?? "");
			let entries: Awaited<ReturnType<typeof fs.readdir>>;
			try {
				entries = await fs.readdir(vfsDir, opts);
			} catch (err) {
				if (isEnoent(err)) return [];
				throw err;
			}
			return entries.map((e) =>
				toFileInfo({
					path: `${vfsDir}/${e.name}`,
					name: e.name,
					isDirectory: e.isDirectory,
					isSymbolicLink: e.isSymbolicLink,
					size: e.size,
					mtime: e.mtime,
				}),
			);
		},
		async rm(path: string, options?: RmOptions): Promise<void> {
			try {
				await fs.rm(toVfsPath(path), {
					...(options?.recursive ? { recursive: true as const } : {}),
					...(options?.force ? { force: true as const } : {}),
				});
			} catch (err) {
				if (options?.force && isEnoent(err)) return;
				throw err;
			}
		},
		async cp(src: string, dest: string): Promise<void> {
			const bytes = await this.readFileBytes(src);
			if (bytes === null) {
				throw Object.assign(new Error(`ENOENT: ${src}`), { code: "ENOENT" });
			}
			await this.writeFileBytes(dest, bytes);
		},
		async mv(src: string, dest: string): Promise<void> {
			await fs.rename(toVfsPath(src), toVfsPath(dest));
		},
		async symlink(target: string, linkPath: string): Promise<void> {
			const link = toVfsPath(linkPath);
			await ensureParentDir(fs, link);
			await fs.symlink(scopedSymlinkTarget(target, link), link);
		},
		async readlink(path: string): Promise<string> {
			return fromVfsPath(await fs.readlink(toVfsPath(path)));
		},
		async glob(
			pattern: string,
			options?: WorkspaceGlobOptions,
		): Promise<TediFileInfo[]> {
			// `?? default` and not `|| default`: an explicit empty array is a
			// caller asking for the unfiltered walk, not an absent option.
			const exclude = options?.exclude ?? WORKSPACE_GLOB_DEFAULT_EXCLUDE;
			const matches = await fs.find(VFS_ROOT, pattern, {
				exclude: [...exclude],
			});
			return matches.map((m) =>
				toFileInfo({
					path: m.path,
					name: m.path.split("/").pop() ?? m.path,
					isDirectory: m.type === "dir",
				}),
			);
		},
		async deleteFile(path: string): Promise<boolean> {
			try {
				await fs.rm(toVfsPath(path), {});
				return true;
			} catch (err) {
				if (isEnoent(err)) return false;
				throw err;
			}
		},
		async diffContent(path: string, newContent: string): Promise<string> {
			const existing = (await this.readFile(path)) ?? "";
			const { createPatch } = await import("diff");
			return createPatch(path, existing, newContent);
		},
	} as TediWorkspaceFs;
}

/** Called inside the owning workspace DO's concurrency barrier. */
export async function writeReversibleWorkspaceFile(
	workspace: Pick<TediWorkspaceFs, "readFile" | "writeFile">,
	path: string,
	content: string,
): Promise<{ previousContent: string | null }> {
	if (typeof content !== "string" || content.length > 250_000)
		throw new Error("Content exceeds the reversible workspace limit (250000)");
	const previousContent = await workspace.readFile(path);
	if (previousContent !== null && previousContent.length > 250_000)
		throw new Error(
			"Existing file exceeds the reversible workspace limit (250000)",
		);
	await workspace.writeFile(path, content);
	return { previousContent };
}

/** Compare and restore at the owner; a conflict never mutates current bytes. */
export async function restoreWorkspaceFile(
	workspace: Pick<TediWorkspaceFs, "readFile" | "writeFile" | "deleteFile">,
	path: string,
	expectedContent: string,
	previousContent: string | null,
): Promise<void> {
	if (
		typeof expectedContent !== "string" ||
		expectedContent.length > 250_000 ||
		(previousContent !== null &&
			(typeof previousContent !== "string" || previousContent.length > 250_000))
	)
		throw new Error("Invalid reversible workspace receipt");
	if ((await workspace.readFile(path)) !== expectedContent)
		throw new Error(
			"workspace_rollback_conflict: file changed after the approved write",
		);
	if (previousContent === null) await workspace.deleteFile(path);
	else await workspace.writeFile(path, previousContent);
}

/** Preserve idempotent mkdir without swallowing permission or storage errors. */
export async function ensureVfsDirectory(
	fs: Pick<WorkspaceVfs["fs"], "stat" | "mkdir">,
	path: string,
	options?: MkdirOptions,
): Promise<void> {
	if (options?.recursive) {
		try {
			if ((await fs.stat(path)).isDirectory) return;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	await fs.mkdir(path, options);
}

async function ensureParentDir(
	fs: Pick<WorkspaceVfs["fs"], "stat" | "mkdir">,
	vfsPath: string,
): Promise<void> {
	const parent = vfsPath.slice(0, vfsPath.lastIndexOf("/"));
	if (!parent || parent === VFS_ROOT) return;
	await ensureVfsDirectory(fs, parent, { recursive: true });
}
