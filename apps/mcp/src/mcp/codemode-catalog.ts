import { resolveProvider } from "@cloudflare/codemode";
import type { CatalogueTransportCallback } from "@tedix/api-contract/schemas/tools";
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
	// Native catalog clients validate results against this established full
	// descriptor and resolve rows by their `native` field, so native search
	// keeps full rows and metadata unless the client opts out.
	return execute(
		config.endpoint === "catalog/describe"
			? { ...input, includeOutputSchema: true }
			: { includeMetadata: true, detail: "full", ...input },
	);
};
