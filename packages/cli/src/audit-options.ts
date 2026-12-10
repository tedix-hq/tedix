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
