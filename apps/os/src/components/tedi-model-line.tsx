import { useQuery } from "@tanstack/react-query";
import { modelPayerLabel } from "@/lib/model-selection";
import {
	modelCatalogQueryOptions,
	tediDetailQueryOptions,
} from "@/lib/query-options/tedis";

/**
 * The model a tedi answers with and whose account pays for it: "GPT-6.1 Terra
 * (uses Tedix credits)". Undefined until it is known.
 */
export function useTediModelLine(tediId: string | null): string | undefined {
	const tedi = useQuery({
		...tediDetailQueryOptions(tediId ?? ""),
		enabled: tediId !== null,
		staleTime: 60_000,
	});
	const catalog = useQuery({
		...modelCatalogQueryOptions(),
		enabled: tediId !== null,
		staleTime: 60_000,
	});
	const model = tedi.data?.primaryModel;
	if (!model || !catalog.data) return undefined;
	const listed = catalog.data.models.find(({ ref }) => ref === model.ref);
	return listed?.allowed && !model.gone
		? `${listed.label} (${modelPayerLabel(listed)})`
		: `${model.label} (not available)`;
}
