import { WorkExecutorSchema } from "@tedix/api-contract/schemas/work-execution";

export const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
	return UUID_RE.test(value.trim());
}

/** Parse --expected-work-item-version before anything is sent to the board. */
export function parseExpectedWorkItemVersion(
	value: string | undefined,
): number | undefined {
	if (value === undefined) return undefined;
	const text = value.trim();
	const version = Number(text);
	if (!/^\d+$/.test(text) || !Number.isSafeInteger(version) || version < 1)
		throw new Error("--expected-work-item-version must be a positive integer");
	return version;
}

/** Parse a flag value against an enum schema, failing with one plain line. */
export function parseFlagChoice<T extends string>(
	flag: string,
	schema: {
		options: readonly T[];
		safeParse(value: unknown): { success: true; data: T } | { success: false };
	},
	value: unknown,
): T {
	const parsed = schema.safeParse(value);
	if (parsed.success) return parsed.data;
	throw new Error(
		`${flag} must be one of ${schema.options.join("|")}, got "${String(value)}"`,
	);
}

/** `--executor local:tedi`: the tedi lane on a local runner, not the cloud tedi. */
export const LOCAL_TEDI_EXECUTOR = "local:tedi";

export function workExecutorArg(
	value: string | undefined,
	flag = "--executor",
) {
	if (value === undefined) return undefined;
	if (value.trim() === LOCAL_TEDI_EXECUTOR) return LOCAL_TEDI_EXECUTOR;
	const parsed = WorkExecutorSchema.safeParse(value.trim());
	if (!parsed.success)
		throw new Error(
			`${flag} must be one of the built-in executors or a local-<name> lane, got "${value}"`,
		);
	return parsed.data;
}
