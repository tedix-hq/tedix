export type MergePreference = "mine" | "theirs";

/** Conflict paths found so far, and which side resolves them. */
export type Conflicts = string[] & { prefer?: MergePreference };

export function preferredSide<T>(conflicts: Conflicts, mine: T, theirs: T): T {
	return conflicts.prefer === "mine" ? mine : theirs;
}
