import type { OrganizationTarget } from "./agent-context-targets";
import type { ReadJson } from "./hooks/cli-json-read";

export interface LearnDeps {
	home?: string;
	read?: ReadJson;
	write?: (line: string) => void;
	targets?: Map<string, OrganizationTarget>;
	defaultTarget?: OrganizationTarget | undefined;
	/** Retry pause (tests). */
	sleep?: (ms: number) => Promise<void>;
}

export function parseLearningDate(value: string, flag: string): Date {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
		throw new Error(`${flag} must be a date, e.g. 2026-01-01`);
	const [year, month, day] = value.split("-").map(Number);
	const date = new Date(Date.UTC(year!, month! - 1, day));
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month! - 1 ||
		date.getUTCDate() !== day
	)
		throw new Error(`${flag} must be a date, e.g. 2026-01-01`);
	return date;
}
