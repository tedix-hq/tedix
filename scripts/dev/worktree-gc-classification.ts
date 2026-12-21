export type WorktreeEntry = {
	path: string;
	head: string;
	/** Short branch name, or null when detached. */
	branch: string | null;
	locked: boolean;
	bare: boolean;
};

export type WorktreeFacts = {
	exists: boolean;
	changedFiles: number;
	inUse: boolean;
	idleHours: number;
	merged: boolean;
	interrupted?: boolean;
};

export type Verdict =
	| "missing"
	| "locked"
	| "in-use"
	| "recent"
	| "dirty"
	| "unmerged"
	| "interrupted"
	| "merged";

/** Only these verdicts are acted on by `--apply`. */
export const REMOVABLE: ReadonlySet<Verdict> = new Set([
	"missing",
	"merged",
	"interrupted",
]);

export function parseWorktreePorcelain(text: string): WorktreeEntry[] {
	const entries: WorktreeEntry[] = [];
	for (const block of text.split(/\n\n+/)) {
		const lines = block.split("\n").filter(Boolean);
		const path = lines
			.find((line) => line.startsWith("worktree "))
			?.slice("worktree ".length);
		if (!path) continue;
		const branchRef = lines
			.find((line) => line.startsWith("branch "))
			?.slice("branch ".length);
		entries.push({
			path,
			head: lines.find((line) => line.startsWith("HEAD "))?.slice(5) ?? "",
			branch: branchRef ? branchRef.replace(/^refs\/heads\//, "") : null,
			locked: lines.some(
				(line) => line === "locked" || line.startsWith("locked "),
			),
			bare: lines.includes("bare"),
		});
	}
	return entries;
}

/** Checks run cheapest-and-safest first; the first match decides. */
export function classifyWorktree(
	entry: WorktreeEntry,
	facts: WorktreeFacts,
	minIdleHours: number,
): Verdict {
	if (!facts.exists) return "missing";
	if (entry.locked) return "locked";
	if (facts.inUse) return "in-use";
	if (facts.idleHours < minIdleHours) return "recent";
	if (facts.interrupted && facts.merged) return "interrupted";
	if (facts.changedFiles > 0) return "dirty";
	return facts.merged ? "merged" : "unmerged";
}

/** True when `path` is `root` or inside it. */
export function isInside(path: string, root: string): boolean {
	return (
		path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`)
	);
}
