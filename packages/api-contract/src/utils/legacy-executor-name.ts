/**
 * One-release shim for renaming the T3 executor from "thread-host" to "t3"
 * (Work 4b480f1b). CLIs released before the rename still send the earlier
 * name in stored Work and runner policy until the cutover.
 * Delete this module and its callers in the release after the rename.
 */
export const LEGACY_T3_EXECUTOR = "thread-host";

export function isT3Executor(value: string | null | undefined): boolean {
	return value === "t3" || value === LEGACY_T3_EXECUTOR;
}

/**
 * The current spelling of an executor name, a routing key that starts with
 * one (`<executor>.<hash>`) or a quota key (`<executor>/<provider>`).
 * Session keys (`<harness>:<id>`) and principal keys are identities, not
 * executor names, and are returned unchanged.
 */
export function currentExecutorName(value: string): string {
	if (value === LEGACY_T3_EXECUTOR) return "t3";
	const next = value.charAt(LEGACY_T3_EXECUTOR.length);
	return value.startsWith(LEGACY_T3_EXECUTOR) && (next === "." || next === "/")
		? `t3${value.slice(LEGACY_T3_EXECUTOR.length)}`
		: value;
}

/**
 * The name used for shared storage until every supervisor can read both names.
 */
export function storedExecutorName(value: string): string {
	if (value === "t3") return LEGACY_T3_EXECUTOR;
	const next = value.charAt(2);
	return value.startsWith("t3") && (next === "." || next === "/")
		? `${LEGACY_T3_EXECUTOR}${value.slice(2)}`
		: value;
}

/** Translate executor names and routing keys in a runner policy, not provider or session identity. */
export function mapRunnerExecutorNames<T>(
	value: T,
	rename: (name: string) => string,
): T {
	function visit(item: unknown): unknown {
		if (typeof item === "string") return rename(item);
		if (Array.isArray(item)) return item.map(visit);
		if (typeof item !== "object" || item === null) return item;
		return Object.fromEntries(
			Object.entries(item).map(([name, child]) => [rename(name), visit(child)]),
		);
	}
	return visit(value) as T;
}
