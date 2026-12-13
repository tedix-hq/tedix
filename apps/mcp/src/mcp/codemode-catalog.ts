import { resolveProvider, type ResolvedProvider } from "@cloudflare/codemode";
import type { CatalogueTransportCallback } from "@tedix/api-contract/schemas/tools";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import type { CodeModeExecutionRefs } from "./codemode-execution";
import type { ServerContext } from "./server-context";

/** Native configured discovery shares the owning projection, without a WorkerLoader. */
export const executeCatalogOperation: (
	context: ServerContext,
	...args: Parameters<CatalogueTransportCallback>
) => ReturnType<CatalogueTransportCallback> = async (
	context,
	config,
	input,
) => {
	const overrides = context.appMetadata?.mcpConfig?.codeModeNamespaces as
		| Record<string, string>
		| undefined;
	const provider = resolveProvider(buildCatalogProvider(context, overrides));
	const execute =
		provider.fns[config.endpoint === "catalog/search" ? "search" : "describe"];
	if (!execute) throw new Error("Catalog operation unavailable");
	// Native catalog clients validate results against this established full
	// descriptor and resolve rows by their `native` field, so native search
	// keeps full rows and metadata unless the client opts out.
	return execute(
		config.endpoint === "catalog/describe"
			? { ...input, includeOutputSchema: true }
			: { includeMetadata: true, detail: "full", ...input },
	);
};

/** Execution-only requests do not need discovery's full catalog projection. */
export function resolveLazyCatalogProvider(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	executionRefs: CodeModeExecutionRefs,
	collisionKeys: ReadonlySet<string>,
	enrichDiscovery?: () => Promise<void>,
): ResolvedProvider {
	let resolving: Promise<ResolvedProvider> | undefined;
	const resolveCatalog = async () => {
		await enrichDiscovery?.();
		return resolveProvider(
			buildCatalogProvider(
				serverCtx,
				namespaceOverrides,
				executionRefs,
				collisionKeys,
			),
		);
	};
	return {
		name: "discover",
		fns: Object.fromEntries(
			[
				"search",
				"describe",
				"list_namespaces",
				"read_result",
				"ls",
				"read",
			].map((name) => [
				name,
				async (...args: unknown[]) => {
					const resolved = await (resolving ??= resolveCatalog());
					const result = await resolved.fns[name]!(...args);
					// Token telemetry: discovery output stays in the sandbox, but its
					// size is what a direct client would have read. read_result pages
					// a tool result, so it is not discovery.
					if (name !== "read_result")
						executionRefs.discoverResultChars +=
							JSON.stringify(result)?.length ?? 0;
					return result;
				},
			]),
		),
	};
}
