import { Warning } from "@phosphor-icons/react";
import type { LocalExecutor } from "@tedix/api-contract/schemas/runner-routing";
import { Badge } from "@/components/kumo/badge";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Progress } from "@/components/kumo/progress";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { formatNumber, formatPercentPoints } from "@/lib/format";
import type { ProviderSummary } from "@/lib/runner-policy-providers-read";
import { absoluteTime, relativeTime } from "@/lib/time";

export function ProvidersSection({
	providers,
	canEdit,
	busy,
	onToggleDirect,
}: {
	providers: ProviderSummary[];
	canEdit: boolean;
	busy: boolean;
	onToggleDirect: (executor: LocalExecutor, enabled: boolean) => void;
}) {
	return (
		<SettingsSection aria-label="Providers">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Providers</SectionTitle>
					<SectionDescription>
						Connection status, billing source, remaining allowance, and active
						back-off for each provider.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
					{providers.map((provider) => {
						const hasAllowance = provider.allowanceLeftPercent !== null;
						const allowanceTone =
							provider.allowanceLeftPercent !== null &&
							provider.allowanceLeftPercent <= 15
								? "text-kumo-danger"
								: provider.allowanceLeftPercent !== null &&
									  provider.allowanceLeftPercent <= 35
									? "text-kumo-warning"
									: "text-kumo-subtle";
						return (
							<Surface
								key={provider.id}
								className="grid content-between gap-3 rounded-lg border border-kumo-line p-3.5"
							>
								<div className="grid gap-1.5">
									<div className="flex items-start justify-between gap-2">
										<div className="min-w-0">
											<Text
												as="h4"
												role="control"
												weight="semibold"
												tone="strong"
											>
												{provider.name}
											</Text>
											<Text as="p" role="caption" tone="secondary">
												{provider.billing}
											</Text>
										</div>
										<Badge
											appearance="dot"
											variant={provider.statusTone}
											title={provider.statusSource}
										>
											{provider.statusLabel}
										</Badge>
									</div>

									{provider.backoffUntil && (
										<div className="flex items-start gap-1.5 text-kumo-warning">
											<span className="flex h-lh shrink-0 items-center">
												<Warning size={14} weight="fill" />
											</span>
											<Text as="span" role="caption">
												Back-off ({provider.backoffKind ?? "budget"}) until{" "}
												{absoluteTime(provider.backoffUntil)}
												{provider.backoffSource &&
													` · ${provider.backoffSource}`}
											</Text>
										</div>
									)}
								</div>

								<div className="grid gap-2">
									{hasAllowance ? (
										<div className="grid gap-1">
											<div className="flex items-center justify-between gap-2">
												<Text
													as="span"
													role="caption"
													className={allowanceTone}
												>
													{formatPercentPoints(provider.allowanceLeftPercent)}{" "}
													allowance left
												</Text>
												{provider.resetsAt && (
													<Text as="span" role="caption" tone="secondary">
														Resets {relativeTime(provider.resetsAt)}
													</Text>
												)}
											</div>
											<Progress
												value={provider.allowanceLeftPercent ?? 0}
												aria-label={`${provider.name} remaining allowance`}
											/>
											{provider.allowanceSource && (
												<Text as="p" role="caption" tone="secondary">
													Reported by {provider.allowanceSource}
												</Text>
											)}
											{provider.pace && (
												<Text
													as="span"
													role="caption"
													className={
														provider.pace.ahead
															? "text-kumo-warning"
															: "text-kumo-subtle"
													}
												>
													{provider.pace.ahead
														? "Weekly allowance under pressure"
														: "On track for the week"}
													: {formatPercentPoints(provider.pace.usedPercent)}{" "}
													used, pace allows{" "}
													{formatPercentPoints(provider.pace.allowedPercent)} by
													now (keeps{" "}
													{formatPercentPoints(provider.pace.reservePercent)} in
													reserve)
													{provider.pace.burnPercentPerHour !== undefined &&
														` · ${formatNumber(provider.pace.burnPercentPerHour, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} percentage points/hour`}
													{provider.pace.floorAt &&
														` · floor forecast ${relativeTime(provider.pace.floorAt)}`}
													{provider.pace.resetsAt &&
														` · weekly reset ${absoluteTime(provider.pace.resetsAt)}`}
												</Text>
											)}
										</div>
									) : (
										<Text as="p" role="caption" tone="secondary">
											{provider.kind === "direct"
												? "Direct Tedix runner"
												: `${provider.activeTierCount} of 3 tiers active`}
										</Text>
									)}

									{provider.subscriptionUse && (
										<Text as="p" role="caption" tone="secondary">
											Estimated over the past 7 days{" · "}
											{formatPercentPoints(
												provider.subscriptionUse.interactivePercent,
											)}{" "}
											interactive,{" "}
											{formatPercentPoints(
												provider.subscriptionUse.runnerPercent,
											)}{" "}
											runner
											{provider.subscriptionUseSource &&
												` · ${provider.subscriptionUseSource}`}
										</Text>
									)}

									{provider.liveModelCount > 0 && (
										<Text as="p" role="caption" tone="secondary">
											{provider.liveModelCount} live{" "}
											{provider.liveModelCount === 1 ? "model" : "models"}
											{provider.liveModelsSource &&
												` · ${provider.liveModelsSource}`}
										</Text>
									)}

									{provider.kind === "direct" && canEdit && (
										<div className="flex items-center justify-between border-t border-kumo-hairline pt-2">
											<Text as="span" role="caption" tone="secondary">
												Allow {provider.name} to run Work
											</Text>
											<Switch
												aria-label={`Enable ${provider.name}`}
												checked={provider.enabledInRunners}
												disabled={busy}
												onCheckedChange={(checked) =>
													onToggleDirect(
														provider.directExecutor ?? "tedi",
														checked === true,
													)
												}
											/>
										</div>
									)}
								</div>
							</Surface>
						);
					})}
				</div>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
