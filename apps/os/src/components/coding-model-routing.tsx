import {
	ProviderFallbackRow,
	TedixCreditsRow,
} from "./coding-models-provider-row";
import { BackgroundModelField } from "./coding-models-background";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { PageSection, SectionTitle } from "@/components/kumo/page";
import { SettingsRows } from "@/components/kumo/settings-row";
import { setProviderFallback, setTedixCredits } from "@/lib/runner-policy";
import type { CodingModels } from "./use-coding-models";

/**
 * Billing choices sit in one aligned card with what each one costs in plain
 * view. The background model is advanced and stays folded until opened.
 */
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
			<PageSection aria-label="Billing" className="mt-5 gap-4">
				<SectionTitle>Billing</SectionTitle>
				<SettingsRows>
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
				</SettingsRows>
			</PageSection>
			<PageSection aria-label="Advanced">
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Advanced: background model
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<SettingsRows className="mt-2">
							<BackgroundModelField
								policy={policy}
								models={chatCatalog.data?.models ?? []}
								disabled={!canEdit || busy}
								onChange={(backgroundModelRef) =>
									commit(() => ({ ...policy, backgroundModelRef }))
								}
							/>
						</SettingsRows>
					</CollapsibleDefaultContent>
				</Collapsible>
			</PageSection>
		</>
	);
}
