import type { CliOptions } from "./shared";
import { requireValue } from "./option-values";

const valueOptions = {
	"--actor": "actorId",
	"--action": "action",
	"--resource-type": "resourceType",
	"--resource-id": "resourceId",
	"--resource": "resource",
	"--subject": "subject",
	"--since": "since",
	"--until": "until",
	"--format": "format",
	"-o": "out",
	"--out": "out",
} as const;

export const auditOptionNames = Object.keys(valueOptions);

const timeFilters = ["--since", "--until"];
const eventFilters = [
	...timeFilters,
	"--actor",
	"--action",
	"--resource-type",
	"--resource-id",
];
const optionsByVerb: Record<string, readonly string[]> = {
	search: [...eventFilters, "--limit", "--cursor", "--json"],
	export: [...eventFilters, "--limit", "--format", "-o", "--out"],
	changes: [
		...timeFilters,
		"--actor",
		"--resource",
		"--subject",
		"--limit",
		"--cursor",
		"--json",
	],
	change: [...timeFilters, "--json"],
	activity: [...timeFilters, "--actor", "--limit", "--json"],
};
const verbOptions = new Set([
	...auditOptionNames,
	"--limit",
	"--cursor",
	"--json",
]);

export function validateAuditOptions(
	verb: string | undefined,
	flags: readonly string[],
): void {
	const allowed =
		verb && Object.hasOwn(optionsByVerb, verb)
			? optionsByVerb[verb]
			: undefined;
	if (!allowed) return;
	for (const flag of flags) {
		if (verbOptions.has(flag) && !allowed.includes(flag)) {
			throw new Error(`${flag} is not valid with audit ${verb}`);
		}
	}
}

/** Consume one `tedix audit` option; return its final argv index, or undefined. */
export function parseAuditOption(
	args: string[],
	index: number,
	options: CliOptions,
): number | undefined {
	const arg = args[index];
	if (arg && Object.hasOwn(valueOptions, arg)) {
		const field = valueOptions[arg as keyof typeof valueOptions];
		(options.audit ??= {})[field] = requireValue(arg, args[index + 1]);
		return index + 1;
	}
	return undefined;
}
