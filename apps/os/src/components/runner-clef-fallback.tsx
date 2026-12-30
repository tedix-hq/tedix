import { ArrowDown, ArrowUp } from "@phosphor-icons/react";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RoutingTier } from "@tedix/api-contract/schemas/runner-routing";
import { useState } from "react";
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
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { EFFORT_LABELS, ROUTING_TIERS, TIER_LABELS } from "@/lib/runner-policy";
import { readTierFallbackRoutes } from "@/lib/runner-policy-tiers";

export function ClefAndFallbackSection({
	policy,
	canEdit,
	busy,
	onMoveRoute,
}: {
	policy: OrganizationRunnerPolicy;
	canEdit: boolean;
	busy: boolean;
	onMoveRoute: (tier: RoutingTier, fromIndex: number, toIndex: number) => void;
}) {
	const [selectedTier, setSelectedTier] = useState<RoutingTier>("general");
	const routes = readTierFallbackRoutes(policy, selectedTier);

	return (
		<SettingsSection aria-label="How Tedix picks a model for each task">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Fallback order</SectionTitle>
					<SectionDescription>
						Tedix picks the available model with the best measured success rate.
						Cost breaks ties. Until there are enough results, it uses the
						default choice.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-4">
				<div className="grid gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<SegmentedControl<RoutingTier>
							ariaLabel="Kind of task"
							compact
							value={selectedTier}
							options={ROUTING_TIERS.map((tier) => ({
								value: tier,
								label: TIER_LABELS[tier],
							}))}
							onValueChange={setSelectedTier}
						/>
					</div>

					{routes.length === 0 ? (
						<Text as="p" role="caption" tone="secondary">
							No models are set up for this kind of task.
						</Text>
					) : (
						<Collapsible>
							<CollapsibleDefaultTrigger>
								First: {routes[0]!.label} · View order ({routes.length})
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent>
								<ol className="divide-y divide-kumo-hairline">
									{routes.map((route, pos) => (
										<li
											key={`${route.index}:${route.label}`}
											className="flex items-center gap-3 py-1"
										>
											<Text role="caption">{pos + 1}</Text>
											<div className="min-w-0 flex-1">
												<Text className="wrap-anywhere">{route.label}</Text>
												<Text as="p" role="caption" tone="secondary">
													{route.effort
														? (EFFORT_LABELS[route.effort] ?? route.effort)
														: "Default"}{" "}
													effort
												</Text>
											</div>
											{canEdit && (
												<span className="inline-flex items-center gap-1">
													<Button
														size="xs"
														variant="ghost"
														aria-label={`Move ${route.label} up`}
														disabled={busy || pos === 0}
														onClick={() =>
															onMoveRoute(
																selectedTier,
																route.index,
																routes[pos - 1]!.index,
															)
														}
													>
														<ArrowUp size={14} />
													</Button>
													<Button
														size="xs"
														variant="ghost"
														aria-label={`Move ${route.label} down`}
														disabled={busy || pos === routes.length - 1}
														onClick={() =>
															onMoveRoute(
																selectedTier,
																route.index,
																routes[pos + 1]!.index,
															)
														}
													>
														<ArrowDown size={14} />
													</Button>
												</span>
											)}
										</li>
									))}
								</ol>
							</CollapsibleDefaultContent>
						</Collapsible>
					)}
				</div>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
