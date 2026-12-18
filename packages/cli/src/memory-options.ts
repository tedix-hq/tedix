import type { CliOptions } from "./shared";
import { requireValue } from "./option-values";

const valueOptions = {
	"--workspace": "workspace",
	"--tedi": "tedi",
	"-o": "out",
	"--out": "out",
} as const;

/**
 * Consume one `tedix memory` option; return its final argv index, or undefined.
 * Here `--workspace` names the source or destination workspace, while `-w`
 * still selects the login profile.
 */
export function parseMemoryOption(
	args: string[],
	index: number,
	options: CliOptions,
): number | undefined {
	const arg = args[index];
	if (arg && Object.hasOwn(valueOptions, arg)) {
		const field = valueOptions[arg as keyof typeof valueOptions];
		(options.memoryTransfer ??= {})[field] = requireValue(arg, args[index + 1]);
		return index + 1;
	}
	return undefined;
}
