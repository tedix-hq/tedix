import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import type { FlowContext } from "./flow-context";
import { errorText } from "./format-trace-inspect";
import { innerToolError, toolErrorEnvelope } from "./gateway-projection";

export const FLOW_UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FlowError {
	code?: string;
	status?: number;
	message: string;
}

interface FlowResult {
	value: unknown;
	error?: FlowError;
}

/**
 * Run one Code Mode snippet and split a structured contract error from a value.
 * A gateway-truncated result is unparseable, so it is an error rather than data.
 */
async function runSource(
	ctx: FlowContext,
	source: string,
	destructiveApprovalReason?: string,
): Promise<FlowResult> {
	try {
		const raw = destructiveApprovalReason
			? await ctx.client.runCodeWithDestructiveApproval(
					source,
					destructiveApprovalReason,
				)
			: await ctx.client.runCode(source);
		const normalized = normalizeCodeResult(raw);
		if (normalized.truncated) {
			return {
				value: normalized.value,
				error: {
					code: "RESULT_TRUNCATED",
					message: truncationErrorMessage(normalized),
				},
			};
		}
		const { value } = normalized;
		const error = flowErrorFromValue(value);
		return error ? { value, error } : { value };
	} catch (error) {
		const message = errorText(error);
		// Reading a failed run's status is a successful read: the gateway
		// reports it as a tool error only because the run record has an error.
		const result = (
			toolErrorEnvelope(message) as { result?: unknown } | undefined
		)?.result;
		if (
			result &&
			typeof result === "object" &&
			typeof (result as Record<string, unknown>).status === "string" &&
			(result as Record<string, unknown>).ok !== false
		) {
			return { value: result };
		}
		return { value: undefined, error: { message: innerToolError(message) } };
	}
}

/**
 * oRPC contract errors cross Code Mode as a structured RESULT value rather than
 * a thrown exception, so success is decided by inspecting the value.
 */
function flowErrorFromValue(value: unknown): FlowError | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	if (record.ok === false) {
		const message =
			typeof record.error === "string"
				? record.error
				: typeof record.message === "string"
					? record.message
					: "gateway rejected the call";
		return { code: "GATEWAY_REJECTED", message };
	}
	const code = typeof record.code === "string" ? record.code : undefined;
	const status = typeof record.status === "number" ? record.status : undefined;
	const message =
		typeof record.message === "string" ? record.message : undefined;
	const isError =
		code !== undefined &&
		(record.defined === true || (status !== undefined && status >= 400));
	if (!isError) return undefined;
	return {
		...(code ? { code } : {}),
		...(status !== undefined ? { status } : {}),
		message: message ?? code ?? "flow error",
	};
}

type FlowCallable =
	| "flow.run"
	| "flow.status"
	| "flow.cancel"
	| "flow.inspect"
	| "flow.list"
	| "flow.tools";

function flowInput(
	ctx: FlowContext,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const tediSlug = ctx.flow.as?.trim();
	if (!tediSlug) return args;
	if (FLOW_UUID_RE.test(tediSlug)) {
		throw new Error("flow --as requires a tedi slug, not a UUID");
	}
	return { ...args, tediSlug };
}

/** Build and run one fixed gateway-native `flow.*` snippet. */
export async function flowCall(
	ctx: FlowContext,
	callable: FlowCallable,
	args: Record<string, unknown>,
	destructiveApprovalReason?: string,
): Promise<FlowResult> {
	// Parse JSON at execution time so __proto__ stays data, not a literal setter.
	const input = codeModeLiteral(JSON.stringify(flowInput(ctx, args)));
	return runSource(
		ctx,
		`async () => await ${callable}(JSON.parse(${input}))`,
		destructiveApprovalReason,
	);
}

export function pickString(
	value: unknown,
	...keys: string[]
): string | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	for (const key of keys) {
		const found = record[key];
		if (typeof found === "string" && found) return found;
	}
	return undefined;
}

export function unwrapFlowRow(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object") return {};
	const record = value as Record<string, unknown>;
	// Handlers can return the row directly or inside an envelope.
	for (const key of ["data", "run", "skill", "entry"]) {
		const nested = record[key];
		if (nested && typeof nested === "object" && !Array.isArray(nested)) {
			return nested as Record<string, unknown>;
		}
	}
	return record;
}
