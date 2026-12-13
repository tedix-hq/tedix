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
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { EFFORT_LABELS, ROUTING_TIERS, TIER_LABELS } from "@/lib/runner-policy";
import { readTierFallbackRoutes } from "@/lib/runner-policy-tiers";

export function ClefAndFallbackSection({
	policy,
	canEdit,
	busy,
	onUpdateClef,
	onMoveRoute,
}: {
	policy: OrganizationRunnerPolicy;
	canEdit: boolean;
	busy: boolean;
	onUpdateClef: (next: { decide?: "clef" | "rules" }) => void;
	onMoveRoute: (tier: RoutingTier, fromIndex: number, toIndex: number) => void;
}) {
	const decide = policy.routing.decide ?? "clef";
	const [selectedTier, setSelectedTier] = useState<RoutingTier>("general");
	const routes = readTierFallbackRoutes(policy, selectedTier);

	return (
		<SettingsSection aria-label="How Tedix picks a model for each task">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>
						How Tedix picks a model for each task, and what it tries next
					</SectionTitle>
					<SectionDescription>
						Tedix picks the available model with the best measured success rate.
						Cost breaks ties. Until there are enough results, it uses the routing
						profile&apos;s default. The fallback order applies when you choose
						fallback rules only.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-4">
				<div className="flex flex-wrap items-center gap-4">
					<div className="grid gap-1">
						<Text as="span" role="label" weight="medium">
							Decision maker
						</Text>
						{canEdit ? (
							<SegmentedControl<"clef" | "rules">
								ariaLabel="Decision maker"
								compact
								value={decide}
								options={[
									{ value: "clef", label: "Tedix picks" },
									{ value: "rules", label: "Fallback rules only" },
								]}
								onValueChange={(next) =>
									!busy && onUpdateClef({ decide: next })
								}
							/>
						) : (
							<Text as="span" role="body">
								{decide === "clef" ? "Tedix picks" : "Fallback rules only"}
							</Text>
						)}
					</div>
				</div>

				<div className="grid gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<Text as="h4" role="control" weight="medium" tone="strong">
							Fallback order
						</Text>
						<SegmentedControl<RoutingTier>
							ariaLabel="Fallback tier"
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
							No routes configured for this tier.
						</Text>
					) : (
						<Table containerClassName="rounded-lg border border-kumo-line">
							<TableHeader>
								<TableRow>
									<TableHead className="w-12">#</TableHead>
									<TableHead>Provider & model</TableHead>
									<TableHead>Effort</TableHead>
									{canEdit && (
										<TableHead className="w-28 text-end">Order</TableHead>
									)}
								</TableRow>
							</TableHeader>
							<TableBody>
								{routes.map((route, pos) => (
									<TableRow key={`${route.index}:${route.label}`}>
										<TableCell>{pos + 1}</TableCell>
										<TableCell>{route.label}</TableCell>
										<TableCell>
											{route.effort
												? (EFFORT_LABELS[route.effort] ?? route.effort)
												: "Default"}
										</TableCell>
										{canEdit && (
											<TableCell className="text-end">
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
											</TableCell>
										)}
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}
				</div>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
