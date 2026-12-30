import { resolveProvider } from "@cloudflare/codemode";
import type { CatalogueTransportCallback } from "@tedix/api-contract/schemas/tools";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { buildCatalogProvider } from "./codemode-catalog-provider";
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
	const { detail, ...args } = input;
	const describe = config.endpoint === "catalog/describe";
	const result = await execute(
		describe
			? { includeOutputSchema: true, ...args }
			: { includeMetadata: true, detail: "full", ...args },
	);
	if (detail === "full" || !isRecord(result)) return result;
	if (describe) {
		// Native callers validate against outputSchema; resultType renders the
		// same information for callers that ask for just the input schema.
		if (!result.outputSchema) return result;
		const { resultType: _resultType, ...descriptor } = result;
		return descriptor;
	}
	// The namespace index repeats each ranked row, including any requested
	// schema. Keep native names and freshness in results for released clients.
	const { namespaces: _namespaces, ...page } = result;
	return page;
};
