import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type CodeModeTruncationOptions,
	buildCodeModeResultHandle,
	serializeCodeModeResultForHandle,
	shapeBoundedCodeModeResult,
} from "@tedix/tedi-codemode-core/bounded-result";
import type { CatalogDiscoveryResult } from "./codemode-discovery";
import type { CodeModeResultStore } from "./codemode-result-store";
import type { ServerContext } from "./server-context";

/**
 * Keep an over-budget model-facing result whole in `store` and replace it
 * with a `__tedix_result_handle` envelope the
 * caller pages through `discover.read_result`. Falls back to the truncation
 * envelope when there is no store or the write fails, so nothing new can make
 * a `code` call error. Within budget the value passes through untouched.
 */
export async function shapeCodeModeResultWithHandle(
	result: unknown,
	input: {
		store: CodeModeResultStore | null;
		executionId: string;
		options?: CodeModeTruncationOptions;
	},
): Promise<unknown> {
	const value = serializeCodeModeResult(result, true);
	const shaped = shapeBoundedCodeModeResult(value, input.options);
	if (Object.is(shaped, value) || !input.store) return shaped;
	try {
		const serialized = serializeCodeModeResultForHandle(value);
		const { expiresAt } = await input.store.put(input.executionId, serialized);
		return buildCodeModeResultHandle(
			value,
			serialized,
			{ handle: input.executionId, expiresAt },
			input.options,
		);
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		// R2 binding errors report their numeric code at the end of the message.
		const code = /\((\d+)\)$/.exec(errorMessage)?.[1];
		console.warn({
			message:
				"[MCP] Code Mode result handle store failed; returning truncation envelope",
			errorMessage,
			errorCode: code === undefined ? null : Number(code),
		});
		return shaped;
	}
}

/**
 * Per-app override for the model-facing result token budget (D1
 * `mcpConfig.codeModeResultMaxTokens`). `undefined` means the default budget.
 */
export function resolveCodeModeResultBudget(
	serverCtx: Pick<ServerContext, "appMetadata">,
): CodeModeTruncationOptions | undefined {
	const mcpConfig = serverCtx.appMetadata?.mcpConfig as
		| Record<string, unknown>
		| undefined;
	const configured = mcpConfig?.codeModeResultMaxTokens;
	return typeof configured === "number" &&
		Number.isFinite(configured) &&
		configured > 0
		? { maxTokens: configured }
		: undefined;
}

export function serializeCodeModeResult(
	result: unknown,
	modelFacing = false,
): unknown {
	if (!isCatalogDiscoveryResult(result)) return result;
	// The sandbox keeps the namespace map and per-tool access information.
	const { results, meta } = result;
	if (
		!modelFacing ||
		results.length < 2 ||
		!results.every(
			(row): row is Record<string, unknown> =>
				isRecord(row) &&
				typeof row.callable === "string" &&
				row.callable.startsWith("os.") &&
				!Object.hasOwn(row, "namespace") &&
				row.authorized === true,
		)
	) {
		return { results, meta };
	}
	const organization = results[0]?.organization;
	const sharedOrganization =
		typeof organization === "string" &&
		results.every((row) => row.organization === organization);
	return {
		results: results.map((row) => {
			const compact = { ...row };
			delete compact.authorized;
			if (sharedOrganization) delete compact.organization;
			return compact;
		}),
		meta: {
			...meta,
			rowDefaults: {
				authorized: true,
				...(sharedOrganization ? { organization } : {}),
			},
		},
	};
}

function isCatalogDiscoveryResult(
	result: unknown,
): result is CatalogDiscoveryResult {
	if (!isRecord(result) || Array.isArray(result)) return false;
	return (
		Array.isArray(result.results) &&
		isRecord(result.namespaces) &&
		isRecord(result.meta)
	);
}
