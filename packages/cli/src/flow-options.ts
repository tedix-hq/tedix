import type { CliOptions } from "./shared";
import { requireValue, readNumberOption } from "./option-values";
import { errorText } from "./format-trace-inspect";

/** Default `--watch` horizon in seconds. */
export const DEFAULT_WATCH_SECONDS = 900;

export interface FlowOptions {
	/** `run`: path to the plan file carrying source + `/* tedix *\/` manifest. */
	file?: string;
	/** `run`: existing executable skill UUID; mutually exclusive with file. */
	skill?: string;
	/** Poll until the run settles; optional seconds override. */
	watch?: number;
	/** Tedi slug whose namespace executes the run. */
	as?: string;
	/** Repeatable `--param k=v`, or `--params '<json>'`. */
	param?: string[];
	params?: string;
	/** Override the manifest-derived skill title. */
	title?: string;
	/** Audit reason recorded with the destructive run authorization. */
	reason?: string;
	/** Every `--file` in order; `skill edit` takes several. */
	files?: string[];
	/** `list`: page size. */
	limit?: number;
}

const valueOptions = {
	"--file": "flowFile",
	"--skill": "flowSkill",
	"--params": "flowParams",
	"--title": "flowTitle",
} as const;

/** Consume one flow option; return its final argv index, or undefined. */
export function parseFlowOption(
	args: string[],
	index: number,
	options: CliOptions,
): number | undefined {
	const arg = args[index];
	if (arg && Object.hasOwn(valueOptions, arg)) {
		const field = valueOptions[arg as keyof typeof valueOptions];
		options[field] = requireValue(arg, args[index + 1]);
		if (arg === "--file") (options.flowFiles ??= []).push(options.flowFile!);
		return index + 1;
	}
	switch (arg) {
		// `tedix flow` verb-group flags.
		case "--watch": {
			// A bare `--watch` takes the default horizon so the common case needs no number.
			const value = args[index + 1];
			if (value === undefined || value.startsWith("-")) {
				options.flowWatch = DEFAULT_WATCH_SECONDS;
			} else {
				options.flowWatch = readNumberOption(arg, args[++index]);
			}
			break;
		}
		case "--param":
			// Repeatable: each occurrence appends rather than overwriting, so
			// `--param a=1 --param b=2` carries both.
			(options.flowParam ??= []).push(requireValue(arg, args[++index]));
			break;

		default:
			return undefined;
	}
	return index;
}

/** Merge `--param k=v` repeats and `--params '<json>'` into one params object. */
export function collectParams(options: FlowOptions): Record<string, unknown> {
	const params: Record<string, unknown> = Object.create(null);
	if (options.params) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(options.params);
		} catch (error) {
			throw new Error(`--params is not valid JSON: ${errorText(error)}`);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("--params must be a JSON object");
		}
		Object.assign(params, parsed as Record<string, unknown>);
	}
	for (const entry of options.param ?? []) {
		const index = entry.indexOf("=");
		if (index <= 0) {
			throw new Error(`--param expects k=v, got: ${entry}`);
		}
		const key = entry.slice(0, index);
		const raw = entry.slice(index + 1);
		const numeric = Number(raw);
		const unsafeInteger =
			/^[+-]?\d+$/.test(raw.trim()) && !Number.isSafeInteger(numeric);
		// Let obvious scalars through as typed values; everything else stays a
		// string. Unsafe integers and non-finite values stay strings because
		// numbers cannot preserve them (JSON serializes Infinity as null).
		params[key] =
			raw === "true"
				? true
				: raw === "false"
					? false
					: raw !== "" && Number.isFinite(numeric) && !unsafeInteger
						? numeric
						: raw;
	}
	return params;
}
