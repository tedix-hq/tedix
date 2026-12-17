import type { QueryClient } from "@tanstack/react-query";
import {
	webMcpError,
	type WebMcpToolExecuteOptions,
	type WebMcpToolResult,
} from "@tedix/webmcp-core/model-context";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { toWebMcpFailure } from "@/components/webmcp-execute";

export const MAX_PATCH_OPS = 100;

export type OutputsApi =
	(typeof import("@/lib/api"))["osApi"]["osWorkspaces"]["outputs"];

export interface OutputsWebMcpDeps {
	/** Test seam; production resolves the app singleton at execute time. */
	queryClient?: QueryClient;
}

interface OutputsWebMcpRuntime {
	osApi: (typeof import("@/lib/api"))["osApi"];
	outputDetailQueryOptions: (typeof import("@/lib/query-options/workspaces"))["outputDetailQueryOptions"];
	osQueryKeys: (typeof import("@/lib/os-query-options"))["osQueryKeys"];
	osQueryClient: QueryClient;
}

/**
 * The app modules the tools call into, loaded at execute time. Static value
 * imports of `@/lib/api`, `@/lib/os-query-options`, or `@/router` would drag
 * `window.location` reads and the whole generated route tree into every test
 * environment that imports a component using this hook — the narrow router
 * mocks in output-detail.test.tsx and outputs-page.test.tsx cannot satisfy
 * that. `vi.mock` still intercepts these dynamic imports, so tests keep their
 * seams.
 */
let runtimePromise: Promise<OutputsWebMcpRuntime> | null = null;

export const clientOptions = (options?: WebMcpToolExecuteOptions) =>
	options?.signal ? ([{ signal: options.signal }] as const) : ([] as const);

export function loadRuntime(): Promise<OutputsWebMcpRuntime> {
	runtimePromise ??= Promise.all([
		import("@/lib/api"),
		import("@/lib/os-query-options"),
		import("@/lib/query-options/workspaces"),
		import("@/router"),
	])
		.then(([api, { osQueryKeys }, { outputDetailQueryOptions }, router]) => ({
			osApi: api.osApi,
			outputDetailQueryOptions,
			osQueryKeys,
			osQueryClient: router.osQueryClient,
		}))
		.catch((error) => {
			runtimePromise = null;
			throw error;
		});
	return runtimePromise;
}

export function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function outputDeepLink(id: string): string {
	return `/outputs/${id}`;
}

function isRevisionConflict(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "CONFLICT" || /conflict/i.test(errorMessage(error));
}

/** Shared failure mapping for every CAS revision write. */
export function revisionWriteError(error: unknown): WebMcpToolResult {
	if (isRevisionConflict(error)) {
		return webMcpError(
			`Revision conflict — someone saved a newer revision, so nothing was written. Re-read the output with read_output to get the fresh revision, reapply your edit, and revise again. (${errorMessage(error)})`,
		);
	}
	return toWebMcpFailure(error);
}

export function requiredRevision(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 1
		? value
		: null;
}

export const MISSING_EXPECTED_REVISION =
	"expectedRevision is required: call read_output and pass its `revision` value";

export function nonNegativeInt(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? value
		: null;
}

type OutputRefreshStatus =
	| { cacheReconciled: true }
	| { cacheReconciled: false; note: string };

/** Invalidate generated keys without turning a confirmed write into a failure. */
export async function invalidateOutputQueries(
	runtime: OutputsWebMcpRuntime,
	deps: OutputsWebMcpDeps,
	outputId: string,
): Promise<OutputRefreshStatus> {
	const queryClient = deps.queryClient ?? runtime.osQueryClient;
	try {
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: runtime.outputDetailQueryOptions(outputId).queryKey,
			}),
			queryClient.invalidateQueries({
				queryKey: runtime.osQueryKeys.outputs(),
			}),
		]);
		return { cacheReconciled: true };
	} catch (error) {
		return {
			cacheReconciled: false,
			note: `The output revision is confirmed; refreshing the local view failed (${errorMessage(error)}). Do not retry the write; read the output again or reload to see it.`,
		};
	}
}

/**
 * Tool-facing description overlay for the CAS guard: it tells the browser
 * agent HOW to obtain the value (read_output), which the contract's own
 * description does not.
 */
export const EXPECTED_REVISION_DESCRIPTION =
	"Saved revision from read_output; concurrent saves cause a conflict, so reread before retrying; excludes unsaved shared drafts." as const;

export const WORKSPACE_DRAFT_GUIDANCE =
	"For reviewable workspace edits prefer collaboration proposals via Tedix Code Mode; direct saves preserve unsaved shared drafts separately for comparison.";
