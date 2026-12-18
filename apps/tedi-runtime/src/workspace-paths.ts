/** Root all relative tool paths under the VFS workspace root. */
export const VFS_ROOT = "/workspace";

/**
 * Thrown when a caller path resolves outside the `/workspace` root.
 * NOT an ENOENT — it must propagate as a real error (an escape attempt
 * is a boundary violation, not a missing file), so `isEnoent` never
 * matches it and the adapter rethrows instead of returning null.
 */
export class WorkspacePathError extends Error {
	readonly code = "EWORKSPACE_ESCAPE" as const;
	constructor(readonly requested: string) {
		super(`path escapes workspace root: ${requested}`);
		this.name = "WorkspacePathError";
	}
}

/**
 * Collapse `.` / `..` / empty segments. A `..` that would pop above an
 * absolute root is dropped at the root (POSIX-style), so the result of
 * an absolute input is always absolute and never climbs past `/`.
 */
function normalizeSegments(p: string): string {
	const isAbs = p.startsWith("/");
	const out: string[] = [];
	for (const seg of p.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			out.pop();
			continue;
		}
		out.push(seg);
	}
	return (isAbs ? "/" : "") + out.join("/");
}

/**
 * Map a caller path (relative "repo/x" convention, an SDK-style workspace
 * absolute path such as "/repo/x", or an already-absolute VFS path) to a
 * normalized absolute VFS path CONFINED to `/workspace`.
 *
 * Computer compatibility callers can use "/repo/x". Those are workspace-rooted
 * logical paths, not host filesystem paths; map them to "/workspace/repo/x".
 * Already-rooted "/workspace/..." paths remain unchanged. Relative escapes
 * ("../secret") and explicit VFS-root escapes ("/workspace/../secret") are
 * rejected. The confinement holds identically across the mount subtrees
 * (.r2/, repo/), since every mount lives under the root. A `..` that stays
 * inside the root ("scratch/../repo/x") is allowed. Throws
 * `WorkspacePathError` on escape.
 */
export function toVfsPath(path: string): string {
	const trimmed = path.trim();
	if (trimmed === "" || trimmed === "." || trimmed === "/") return VFS_ROOT;
	const joined =
		trimmed === VFS_ROOT || trimmed.startsWith(`${VFS_ROOT}/`)
			? trimmed
			: trimmed.startsWith("/")
				? `${VFS_ROOT}${trimmed}`
				: `${VFS_ROOT}/${trimmed.replace(/^\.\//, "")}`;
	const normalized = normalizeSegments(joined);
	if (normalized !== VFS_ROOT && !normalized.startsWith(`${VFS_ROOT}/`)) {
		throw new WorkspacePathError(path);
	}
	return normalized;
}

/**
 * A relative target stays relative, as a native link stores it, once it
 * resolves from the link's parent inside the workspace. An absolute target is
 * workspace-rooted. Either way a target that escapes the root is refused.
 */
export function scopedSymlinkTarget(
	target: string,
	vfsLinkPath: string,
): string {
	const trimmed = target.trim();
	if (trimmed === "" || trimmed.startsWith("/")) return toVfsPath(target);
	const parent = vfsLinkPath.slice(0, vfsLinkPath.lastIndexOf("/"));
	const resolved = normalizeSegments(`${parent}/${trimmed}`);
	if (resolved !== VFS_ROOT && !resolved.startsWith(`${VFS_ROOT}/`))
		throw new WorkspacePathError(target);
	return trimmed;
}

export function fromVfsPath(path: string): string {
	if (path === VFS_ROOT) return "";
	return path.startsWith(`${VFS_ROOT}/`)
		? path.slice(VFS_ROOT.length + 1)
		: path;
}
