import {
	ProviderFallbackRow,
	TedixCreditsRow,
} from "./coding-models-provider-row";
import { BackgroundModelField } from "./coding-models-background";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-providers";
import { setProviderFallback, setTedixCredits } from "@/lib/runner-policy";
import type { CodingModels } from "./use-coding-models";

export function CodingModelRouting({
	policy,
	canEdit,
	busy,
	chatCatalog,
	commit,
}: Pick<CodingModels, "policy" | "canEdit" | "chatCatalog" | "commit"> & {
	busy: boolean;
}) {
	return (
		<>
			<TedixCreditsRow
				off={tedixCreditsOff(policy)}
				canEdit={canEdit}
				busy={busy}
				onChange={(on) => commit(() => setTedixCredits(policy, on))}
			/>
			<ProviderFallbackRow
				tedixIncluded={policy.providerFallback === "tedix_included"}
				creditsOff={tedixCreditsOff(policy)}
				canEdit={canEdit}
				busy={busy}
				onChange={(on) => commit(() => setProviderFallback(policy, on))}
			/>
			<BackgroundModelField
				policy={policy}
				models={chatCatalog.data?.models ?? []}
				disabled={!canEdit || busy}
				onChange={(backgroundModelRef) =>
					commit(() => ({ ...policy, backgroundModelRef }))
				}
			/>
		</>
	);
}
