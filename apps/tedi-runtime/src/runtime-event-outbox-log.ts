import { runtimeFailureClasses } from "./runtime-failure-classification";

/**
 * A retired isolate cannot store or send any more events. Log interruptions
 * apart from storage and API failures so both remain visible.
 */
const ISOLATE_RESET_CLASSES: ReadonlySet<string> = new Set([
	"reset because its code was updated",
	"exceeded its memory limit",
	"storage caused object to be reset",
]);

export function failureLog(
	error: unknown,
	failed: string,
	interrupted: string,
): { _tr: string; messageClass?: string[]; exceptionNames?: string[] } {
	const classes = runtimeFailureClasses(error);
	const reset = classes.messageClass?.some((c) => ISOLATE_RESET_CLASSES.has(c));
	return { _tr: reset ? interrupted : failed, ...classes };
}
