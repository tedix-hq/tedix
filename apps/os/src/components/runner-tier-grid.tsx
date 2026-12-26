import { PencilSimple } from "@phosphor-icons/react";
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
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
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
	return (
		<SettingsSection aria-label="Models by tier and provider">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Models by tier</SectionTitle>
					<SectionDescription>
						Which model and effort each provider runs for mechanical, general,
						and hard Work.{" "}
						{canEdit
							? "Click any cell to change its model or turn it off."
							: ""}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<Table containerClassName="rounded-lg border border-kumo-line">
					<TableHeader>
						<TableRow>
							<TableHead className="w-40">Provider</TableHead>
							{ROUTING_TIERS.map((tier) => (
								<TableHead key={tier}>
									{/* Wrapping the description keeps all three tiers inside
									    the Settings column at desktop widths. */}
									<div className="grid min-w-40 gap-0.5 whitespace-normal py-2">
										<span>{TIER_LABELS[tier]}</span>
										<Text
											as="span"
											role="caption"
											tone="secondary"
											weight="normal"
										>
											{TIER_DESCRIPTIONS[tier]}
										</Text>
									</div>
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{providers.map((provider) => (
							<TableRow key={provider.id}>
								<TableCell className="align-top">
									<div className="grid gap-0.5">
										<Text
											as="span"
											role="control"
											weight="medium"
											tone="strong"
										>
											{provider.name}
										</Text>
										<Text as="span" role="caption" tone="secondary">
											{provider.statusLabel}
										</Text>
									</div>
								</TableCell>
								{ROUTING_TIERS.map((tier) => {
									const cell = readTierProviderCell(policy, provider.id, tier);
									const label = cell.modelSlug
										? formatModelLabel(
												provider.id,
												cell.modelSlug,
												provider.liveModels,
											)
										: null;
									return (
										<TableCell key={tier} className="align-top p-1.5">
											<Button
												type="button"
												variant="ghost"
												multiline
												disabled={!canEdit || busy}
												onClick={() => onEditCell(provider, tier)}
												aria-label={`Edit ${provider.name} ${TIER_LABELS[tier]} model`}
												className="group flex w-full !flex-col !items-start !justify-start gap-1 rounded-md border border-transparent px-2.5 py-2 text-left enabled:hover:border-kumo-line enabled:hover:bg-kumo-tint"
											>
												{cell.enabled && cell.modelSlug ? (
													<>
														<div className="flex w-full items-start justify-between gap-1.5">
															<Text
																as="span"
																role="control"
																weight="medium"
																tone="strong"
																className="break-all"
															>
																{label}
															</Text>
															{canEdit && (
																<span className="flex h-lh shrink-0 items-center text-kumo-subtle opacity-0 group-hover:opacity-100">
																	<PencilSimple size={14} />
																</span>
															)}
														</div>
														<div className="flex flex-wrap items-center gap-1.5">
															{label !== cell.modelSlug && (
																<Text
																	as="span"
																	role="caption"
																	tone="secondary"
																	className="break-all"
																>
																	{cell.modelSlug}
																</Text>
															)}
															{cell.effort && (
																<Badge variant="secondary">
																	{EFFORT_LABELS[cell.effort] ?? cell.effort}
																</Badge>
															)}
														</div>
													</>
												) : (
													<div className="flex w-full items-center justify-between gap-1.5 text-kumo-subtle">
														<Text as="span" role="caption" tone="secondary">
															Off
														</Text>
														{canEdit && (
															<span className="opacity-0 group-hover:opacity-100">
																<PencilSimple size={14} />
															</span>
														)}
													</div>
												)}
											</Button>
										</TableCell>
									);
								})}
							</TableRow>
						))}
					</TableBody>
				</Table>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
