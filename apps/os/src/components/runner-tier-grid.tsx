import { PencilSimple } from "@phosphor-icons/react";
import { useState } from "react";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RoutingTier } from "@tedix/api-contract/schemas/runner-routing";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { ProviderLogo } from "./coding-models-identity";
import { Text } from "@/components/kumo/text";
import {
	EFFORT_LABELS,
	ROUTING_TIERS,
	TIER_DESCRIPTIONS,
	TIER_LABELS,
} from "@/lib/runner-policy";
import {
	formatModelLabel,
	type ProviderSummary,
	readTierProviderCell,
} from "@/lib/runner-policy-providers-read";

export {
	CellEditorDialog,
	type CellEditorTarget,
} from "./runner-tier-cell-editor-dialog";

export function TierProviderGridSection({
	policy,
	providers,
	canEdit,
	busy,
	onEditCell,
}: {
	policy: OrganizationRunnerPolicy;
	providers: ProviderSummary[];
	canEdit: boolean;
	busy: boolean;
	onEditCell: (provider: ProviderSummary, tier: RoutingTier) => void;
}) {
	const [tier, setTier] = useState<RoutingTier>("mechanical");
	const [showAll, setShowAll] = useState(false);
	const rules = providers.map((provider) => ({
		provider,
		cell: readTierProviderCell(policy, provider.id, tier),
	}));
	const activeOrWarning = rules.filter(
		({ provider, cell }) =>
			cell.enabled ||
			provider.statusTone === "warning" ||
			provider.statusTone === "error",
	);
	const hiddenCount = rules.length - activeOrWarning.length;
	return (
		<SettingsSection aria-label="Models by kind of task">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Models by kind of task</SectionTitle>
					<SectionDescription>
						Choose a kind of task to see its models.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid min-w-0 gap-2">
				<SegmentedControl
					compact
					ariaLabel="Model rules by task kind"
					value={tier}
					options={ROUTING_TIERS.map((value) => ({
						value,
						label: TIER_LABELS[value],
					}))}
					onValueChange={setTier}
				/>
				<Text role="caption" tone="secondary">
					{TIER_DESCRIPTIONS[tier]}
				</Text>
				<ul className="divide-y divide-kumo-hairline">
					{(showAll ? rules : activeOrWarning).map(({ provider, cell }) => {
						const model = cell.modelSlug
							? formatModelLabel(
									provider.id,
									cell.modelSlug,
									provider.liveModels,
								)
							: "Off";
						const identity = policy.providers?.[provider.id];
						return (
							<li
								key={provider.id}
								className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-2 py-1"
							>
								<div className="flex min-w-0 items-center gap-2">
									{identity && (
										<ProviderLogo provider={identity} className="size-6" />
									)}
									<div className="grid min-w-0">
										<Text weight="medium" className="wrap-anywhere">
											{provider.name}
										</Text>
										<Text role="caption" tone="secondary">
											{provider.statusLabel}
										</Text>
									</div>
								</div>
								<Button
									type="button"
									variant="ghost"
									multiline
									disabled={!canEdit || busy}
									onClick={() => onEditCell(provider, tier)}
									aria-label={`Edit ${provider.name} ${TIER_LABELS[tier]} model`}
									aria-description={[model, cell.modelSlug, cell.effort]
										.filter(Boolean)
										.join(" · ")}
									title={cell.modelSlug ?? undefined}
									className="justify-self-end min-w-0 max-w-full flex-wrap"
								>
									<span className="wrap-anywhere">{model}</span>
									{cell.effort && (
										<Badge variant="secondary">
											{EFFORT_LABELS[cell.effort] ?? cell.effort}
										</Badge>
									)}
									{canEdit && <PencilSimple aria-hidden size={14} />}
								</Button>
							</li>
						);
					})}
				</ul>
				{hiddenCount > 0 && (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="justify-self-start"
						aria-expanded={showAll}
						onClick={() => setShowAll(!showAll)}
					>
						{showAll
							? "Show fewer providers"
							: `Show ${hiddenCount} more switched off`}
					</Button>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
