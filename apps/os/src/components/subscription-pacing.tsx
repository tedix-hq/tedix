import { ClockIcon, GaugeIcon } from "@phosphor-icons/react";
import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	defaultPaceReservePercent,
	paceLine,
	reserveNow,
	startingPaceReserve,
	WEEK_HOURS,
} from "@tedix/api-contract/utils/weekly-pacing";
import { useId, useState } from "react";
import { HarnessMark } from "@/assets/harness-marks";
import { Button } from "@/components/kumo/button";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Slider } from "@/components/kumo/slider";
import { Text } from "@/components/kumo/text";
import { formatPercentPoints } from "@/lib/format";
import { HOUR_MS, subscriptionReadings } from "@/lib/subscription-pacing";
import { absoluteTime, formatDurationMs } from "@/lib/time";
import { useNow } from "@/lib/use-now";

type Subscription = ReturnType<typeof subscriptionReadings>[number];
const percent = (value: number) => formatPercentPoints(value, 12);
const extraLead = 15;

function tomorrowMorning(now: number) {
	const date = new Date(now);
	date.setDate(date.getDate() + 1);
	date.setHours(7, 0, 0, 0);
	return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
		.toISOString()
		.slice(0, 16);
}

function WeeklyReading({ plan, now }: { plan: Subscription; now: number }) {
	if (!plan.usage)
		return (
			<Text role="caption" tone="secondary">
				Weekly usage unavailable
			</Text>
		);

	const left = 100 - plan.usage.used;
	const remaining = plan.usage.reset === null ? null : plan.usage.reset - now;
	const even =
		remaining === null
			? null
			: 100 * Math.min(1, remaining / (WEEK_HOURS * HOUR_MS));
	const difference = even === null ? 0 : even - left;
	const paceStatus =
		difference > 5
			? "Ahead of pace"
			: difference < -5
				? "Behind pace"
				: "On pace";
	return (
		<div className="grid min-w-0 gap-1.5">
			<div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
				<Text weight="medium" className="tabular-nums">
					{formatPercentPoints(left)} left this week
				</Text>
				<span className="type-tedix-caption inline-flex items-center gap-1 text-kumo-subtle">
					<ClockIcon aria-hidden="true" size={14} />
					{remaining === null
						? "Reset time unavailable"
						: `Resets in ${formatDurationMs(remaining)}`}
				</span>
			</div>
			<div
				aria-hidden="true"
				className="relative my-1 h-2 rounded-full bg-kumo-fill"
			>
				<div
					className={`h-full rounded-full ${difference > 5 ? "bg-kumo-warning" : "bg-kumo-brand"}`}
					style={{ width: `${left}%` }}
				/>
				{even !== null && (
					<span
						data-even-pace-marker=""
						className="absolute -inset-y-1 w-0.5 -translate-x-1/2 rounded-full bg-kumo-contrast ring-1 ring-kumo-base"
						style={{ left: `${even}%` }}
					/>
				)}
			</div>
			<div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
				<Text role="caption" tone="secondary">
					{even === null
						? "Even pace unavailable"
						: `Even pace ${formatPercentPoints(even)} left`}
				</Text>
				{even !== null && (
					<span
						className={`type-tedix-caption font-medium ${difference > 5 ? "text-kumo-warning" : "text-kumo-strong"}`}
					>
						{paceStatus}
					</span>
				)}
			</div>
		</div>
	);
}

export function SubscriptionPacing({
	canEdit,
	canUseMore,
	policy,
	revision,
	reports,
	busy,
	conflict,
	failed,
	reset,
	save,
}: {
	canEdit: boolean;
	canUseMore: boolean;
	policy: OrganizationRunnerPolicy;
	revision: number;
	reports: readonly DispatcherHealthReport[];
	busy: boolean;
	conflict: boolean;
	failed: boolean;
	reset: () => void;
	save: (
		policy: OrganizationRunnerPolicy,
		summary: string,
		onSaved: () => void,
	) => void;
}) {
	const { routing } = policy;
	const lead = routing.temporaryPaceLead;
	const leadEnd = lead ? Date.parse(lead.endsAt) : 0;
	const ticking = leadEnd > Date.now();
	const now = useNow(ticking || reports.length > 0, ticking ? 1_000 : 60_000);
	const plans = subscriptionReadings(policy, reports, now);
	const activeLead = now < leadEnd ? lead : null;
	const editorId = useId();
	const endId = useId();
	const [endsAt, setEndsAt] = useState<string | null>(null);
	const endInput = endsAt ?? tomorrowMorning(now);
	const [savingLead, setSavingLead] = useState(false);
	const [selected, setSelected] = useState<string | null>(null);
	const [draft, setDraft] = useState<{
		revision: number;
		value: number;
	} | null>(null);
	const [notice, setNotice] = useState("");
	const editing = draft !== null && plans.some((plan) => plan.id === selected);
	const stale = conflict || (draft !== null && revision !== draft.revision);
	return (
		<SettingsSection aria-label="Subscription pacing">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Subscriptions</SectionTitle>
					<SectionDescription>
						Keep part of each weekly allowance for personal use.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<div className="grid gap-2">
					<div className="grid min-w-0 gap-2 rounded-xl border border-kumo-line p-3">
						<Text role="label">Use more of your coding plans</Text>
						<Text role="caption" tone="secondary">
							{activeLead
								? `Extra usage is on${
										activeLead.plans
											? ` for ${activeLead.plans
													.map(
														(id) =>
															plans.find((plan) => plan.id === id)?.name ?? id,
													)
													.join(", ")}`
											: ""
									} until ${absoluteTime(activeLead.endsAt)}.`
								: `Raise the weekly pace by up to ${extraLead} percentage points until a time you choose.`}{" "}
							The reserves below and near-limit floors still apply.
						</Text>
						{canUseMore && (
							<SettingsForm
								className="flex flex-wrap items-end gap-2"
								onSubmit={(event) => {
									event.preventDefault();
									if (busy || editing) return;
									const end = Date.parse(endsAt ?? tomorrowMorning(Date.now()));
									if (!activeLead && !(end > Date.now())) return;
									reset();
									setSavingLead(true);
									save(
										{
											...policy,
											routing: {
												...routing,
												temporaryPaceLead: activeLead
													? null
													: {
															extraPercent: extraLead,
															endsAt: new Date(end).toISOString(),
														},
											},
										},
										activeLead
											? "Ended extra subscription usage."
											: "Raised the subscription pace temporarily.",
										() => setEndsAt(null),
									);
								}}
							>
								{!activeLead && (
									<div className="grid min-w-0 gap-1">
										<label
											className="type-tedix-caption"
											id={`${endId}-label`}
											htmlFor={endId}
										>
											End time (local)
										</label>
										<Input
											id={endId}
											aria-labelledby={`${endId}-label`}
											type="datetime-local"
											required
											value={endInput}
											onChange={(event) => setEndsAt(event.currentTarget.value)}
											disabled={busy || editing}
										/>
									</div>
								)}
								<Button
									size="sm"
									type="submit"
									className="max-sm:min-h-11"
									disabled={
										busy ||
										editing ||
										(!activeLead && !(Date.parse(endInput) > now))
									}
								>
									{activeLead ? "End extra usage" : "Use more until then"}
								</Button>
							</SettingsForm>
						)}
						{savingLead && failed && (
							<p role="alert" className="type-tedix-caption text-kumo-danger">
								{conflict
									? "Settings changed elsewhere. Review the latest settings and try again."
									: "Couldn’t save extra usage. Try again."}
							</p>
						)}
					</div>
					{plans.map((plan) => {
						const {
							id,
							name,
							vendor,
							executor,
							usage,
							pace,
							interactivePercent,
						} = plan;
						const configured = routing.paceReservePercent?.[id];
						const reserve = configured ?? defaultPaceReservePercent[id] ?? 0;
						const floor =
							routing.nearLimitPercentByExecutor?.[id] ??
							(executor
								? routing.nearLimitPercentByExecutor?.[executor]
								: undefined) ??
							routing.nearLimitPercent;
						const expanded = canEdit && selected === id;
						const next = expanded ? (draft?.value ?? reserve) : reserve;
						const starting = startingPaceReserve(
							id,
							expanded ? (draft?.value ?? configured) : configured,
							interactivePercent,
							routing.personalUse,
						);
						const hoursLeft =
							usage?.reset != null ? (usage.reset - now) / HOUR_MS : null;
						const allowed =
							next === 0 || hoursLeft === null
								? 100 - Math.max(starting, floor)
								: paceLine(
										routing,
										id,
										reserveNow(routing, starting, floor, hoursLeft),
										hoursLeft,
										now,
									);
						const currentAllowed =
							hoursLeft !== null && reserve > 0
								? paceLine(
										routing,
										id,
										reserveNow(
											routing,
											startingPaceReserve(
												id,
												configured,
												interactivePercent,
												routing.personalUse,
											),
											floor,
											hoursLeft,
										),
										hoursLeft,
										now,
									)
								: null;
						const mark =
							vendor === "openai" || id === "codex"
								? "codex"
								: vendor === "anthropic" ||
									  id === "claude-code" ||
									  id === "claudeAgent"
									? "claude-code"
									: null;
						return (
							<div
								key={id}
								role="group"
								aria-label={name}
								className="min-w-0 rounded-xl border border-kumo-line bg-kumo-base"
							>
								<div className="grid min-w-0 gap-3 p-3 sm:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)_auto] sm:items-center sm:gap-4">
									<div className="flex min-w-0 items-center gap-2">
										<span
											aria-hidden="true"
											className="grid size-8 shrink-0 place-items-center rounded-lg bg-kumo-fill text-kumo-strong [&>svg]:size-4"
										>
											{mark ? <HarnessMark harness={mark} /> : <GaugeIcon />}
										</span>
										<Text weight="medium" className="min-w-0 wrap-anywhere">
											{name}
										</Text>
									</div>
									<WeeklyReading plan={plan} now={now} />
									<div className="flex items-center justify-between gap-2 sm:flex-col sm:items-end">
										<Text role="caption" tone="secondary">
											Reserve {percent(reserve)}
										</Text>
										{currentAllowed !== null && (
											<Text role="caption" tone="secondary">
												Estimated routing pace: up to{" "}
												{formatPercentPoints(currentAllowed, 1)} used
											</Text>
										)}
										{canEdit && (
											<Button
												size="sm"
												variant="secondary"
												type="button"
												className="max-sm:min-h-11"
												aria-label={
													expanded
														? `Close ${name} reserve editor`
														: `Edit ${name} reserve`
												}
												aria-expanded={expanded}
												aria-controls={expanded ? editorId : undefined}
												disabled={busy || editing}
												onClick={() => {
													reset();
													setSavingLead(false);
													setNotice("");
													setDraft(null);
													setSelected(expanded ? null : id);
												}}
											>
												{expanded ? "Close editor" : "Edit reserve"}
											</Button>
										)}
									</div>
								</div>
								{expanded && (
									<SettingsForm
										id={editorId}
										className="grid min-w-0 gap-2 rounded-b-xl border-t border-kumo-line bg-kumo-tint p-3"
										onSubmit={(event) => {
											event.preventDefault();
											if (!draft || busy || stale || next === reserve) return;
											save(
												{
													...policy,
													routing: {
														...routing,
														paceReservePercent: {
															...routing.paceReservePercent,
															[id]: next,
														},
													},
												},
												`${name} weekly starting reserve changed from ${percent(reserve)} to ${percent(next)}.`,
												() => {
													setDraft(null);
													setNotice(
														`Saved ${name} reserve at ${percent(next)}.`,
													);
												},
											);
										}}
									>
										<div className="flex flex-wrap items-baseline justify-between gap-x-3">
											<Text role="label">Weekly starting reserve</Text>
											<Text weight="medium" className="tabular-nums">
												{percent(next)}
											</Text>
										</div>
										<Slider
											ariaLabel={`${name} weekly starting reserve (%)`}
											min={0}
											max={100}
											step={0.1}
											largeStep={5}
											value={next}
											disabled={busy || stale}
											onValueChange={(value) => {
												if (!conflict) reset();
												setNotice("");
												setDraft({
													revision: draft?.revision ?? revision,
													value,
												});
											}}
										/>
										<div className="grid gap-1">
											<Text role="caption" tone="secondary">
												Protected floor {percent(floor)} · Personal use and
												owner settings can raise the reserve.
											</Text>
											{pace && (
												<Text role="caption" tone="secondary">
													Clef currently allows{" "}
													{formatPercentPoints(pace.allowedPercent, 1)} used by
													now.
												</Text>
											)}
											<Text
												as="p"
												role="caption"
												weight="medium"
												aria-live="polite"
											>
												{next === 0
													? `Preview · Weekly pacing off. Up to ${formatPercentPoints(allowed, 1)} before the protected floor.`
													: hoursLeft === null
														? `Preview · ${formatPercentPoints(allowed, 1)} of the weekly limit for managed work before tapering.`
														: `Preview · Up to ${formatPercentPoints(allowed, 1)} used by now for managed work. ${formatPercentPoints(Math.max(0, allowed - (usage?.used ?? 0)), 1)} more available under this pace.`}
											</Text>
										</div>
										<div className="flex flex-wrap items-center gap-2">
											<Button
												size="sm"
												type="submit"
												className="max-sm:min-h-11"
												disabled={busy || !draft || stale || next === reserve}
											>
												{busy ? "Saving…" : "Save"}
											</Button>
											<Button
												size="sm"
												variant="secondary"
												type="button"
												className="max-sm:min-h-11"
												disabled={busy || (!draft && !conflict)}
												onClick={() => {
													reset();
													setDraft(null);
													setNotice("Edit canceled.");
												}}
											>
												Cancel
											</Button>
											<div
												role="status"
												className="type-tedix-caption empty:hidden"
											>
												{busy
													? "Saving…"
													: stale && !savingLead
														? "Settings changed elsewhere. Cancel this edit and review the latest reserve."
														: failed && !savingLead
															? "Couldn’t save the reserve. Try again."
															: notice}
											</div>
										</div>
									</SettingsForm>
								)}
							</div>
						);
					})}
					{!plans.length && (
						<Text tone="secondary">No subscriptions available.</Text>
					)}
					{!canEdit && plans.length > 0 && (
						<Text tone="secondary">
							Only an organization owner can change reserves.
						</Text>
					)}
				</div>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
