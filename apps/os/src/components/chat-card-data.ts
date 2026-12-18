import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";

export function asString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

export const TERMINAL_RUN_STATUSES: ReadonlySet<TediRunStatus> =
	new Set<TediRunStatus>(["completed", "failed", "canceled"]);
