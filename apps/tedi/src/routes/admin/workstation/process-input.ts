const MIN_ASYNC_PROCESS_TIMEOUT_MS = 1_000;
const MAX_ASYNC_PROCESS_TIMEOUT_MS = 6 * 60 * 60 * 1000;

type WorkstationJobKind =
	| "dependency_install"
	| "typecheck"
	| "tests"
	| "lint"
	| "build"
	| "deploy"
	| "notebook"
	| "data"
	| "command";

export const DEPENDENCY_GATED_JOB_KINDS = new Set<WorkstationJobKind>([
	"typecheck",
	"tests",
	"lint",
	"build",
	"deploy",
	"notebook",
	"data",
]);

export function parseWorkstationJobKind(
	value: unknown,
): WorkstationJobKind | null {
	return typeof value === "string" &&
		(value === "dependency_install" ||
			value === "typecheck" ||
			value === "tests" ||
			value === "lint" ||
			value === "build" ||
			value === "deploy" ||
			value === "notebook" ||
			value === "data" ||
			value === "command")
		? value
		: null;
}

export function parseOptionalAsyncTimeout(value: unknown): number | null {
	const numeric = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(numeric) || numeric <= 0) return null;
	return Math.min(
		Math.max(Math.trunc(numeric), MIN_ASYNC_PROCESS_TIMEOUT_MS),
		MAX_ASYNC_PROCESS_TIMEOUT_MS,
	);
}

export function parsePort(value: unknown, fallback: number): number | null {
	const port =
		typeof value === "number"
			? value
			: typeof value === "string"
				? Number(value)
				: fallback;
	if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
	return port;
}
