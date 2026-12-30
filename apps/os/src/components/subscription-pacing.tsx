import type { ReportedProviderStatus } from "@tedix/api-contract/schemas/dispatcher-health";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { useId, useState } from "react";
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
import { Text } from "@/components/kumo/text";
import { formatPercentPoints } from "@/lib/format";
import { formatDurationMs } from "@/lib/time";

type Pace = ReportedProviderStatus["pace"];
const percent = (value: number) => formatPercentPoints(value, 12);

function WeeklyReading({ pace }: { pace: Pace }) {
	const remaining = pace?.resetsAt ? Date.parse(pace.resetsAt) - Date.now() : 0;
	if (!pace || (pace.resetsAt && !(remaining > 0)))
		return (
			<Text as="p" role="caption" tone="secondary">
				Weekly usage and even pace unavailable.
			</Text>
		);
	const even = Math.round(
		100 * Math.min(1, remaining / (7 * 24 * 60 * 60 * 1000)),
	);
	return (
		<Text as="p" role="caption" tone="secondary">
			Weekly usage: {formatPercentPoints(100 - pace.usedPercent)} left ·{" "}
			{remaining
				? `Resets in ${formatDurationMs(remaining)} · Even pace: ${percent(even)} left`
				: "Reset time and even pace unavailable"}
			<br />
			Clef allows up to {percent(pace.allowedPercent)} used by now for managed
			work.
		</Text>
	);
}

export function SubscriptionPacing({
	canEdit,
	policy,
	revision,
	pace,
	busy,
	conflict,
	failed,
	reset,
	save,
}: {
	canEdit: boolean;
	policy: OrganizationRunnerPolicy;
	revision: number;
	pace: Pace;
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
	const configured = routing.paceReservePercent?.codex;
	// Unconfigured Codex uses the runner default until a reliable estimate is available.
	const reserve = configured ?? 15;
	const floor =
		routing.nearLimitPercentByExecutor?.codex ?? routing.nearLimitPercent;
	const [draft, setDraft] = useState<{
		revision: number;
		value: string;
	} | null>(null);
	const [notice, setNotice] = useState("");
	const feedback = useId();
	const value = draft?.value ?? String(reserve);
	const next = Number(value);
	const invalid =
		!value.trim() || !Number.isFinite(next) || next < 0 || next > 100;
	const stale = conflict || (draft && revision !== draft.revision);
	const disabled = busy || !draft || stale || invalid || next === reserve;
	let message = notice;
	if (busy) message = "Saving…";
	else if (stale)
		message =
			"Settings changed elsewhere. Cancel this edit and review the latest reserve before editing again.";
	else if (failed) message = "Couldn’t save the reserve. Try again.";
	else if (invalid) message = "Enter a percentage from 0 to 100.";
	else if (!notice && next === 0) message = "Weekly pacing is off at 0%.";
	else if (!notice && next < floor)
		message = "The protected floor still applies.";
	return (
		<SettingsSection aria-label="Subscription pacing">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Subscription pacing</SectionTitle>
					<SectionDescription>
						Lowering the starting reserve lets Clef use more of your weekly
						ChatGPT allowance for managed work earlier. Recent personal use or
						owner settings can raise the reserve. Set 0% to turn off standard
						pacing. The protected floor still applies.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid min-w-0 gap-3">
				<div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
					<Text weight="medium">ChatGPT (Codex)</Text>
					<Text>
						Starting reserve: {percent(reserve)}
						{configured == null ? " (default)" : ""}
					</Text>
					<Text>Protected floor: {percent(floor)}</Text>
				</div>
				<WeeklyReading pace={pace} />
				{canEdit ? (
					<>
						<SettingsForm
							className="flex flex-wrap items-end gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (disabled) return;
								save(
									{
										...policy,
										routing: {
											...routing,
											paceReservePercent: {
												...routing.paceReservePercent,
												codex: next,
											},
										},
									},
									`ChatGPT weekly starting reserve changed from ${percent(reserve)} to ${percent(next)}.`,
									() => {
										setDraft(null);
										setNotice(
											`Saved ChatGPT starting reserve: ${percent(next)}.`,
										);
									},
								);
							}}
						>
							<label className="grid gap-1">
								<Text role="label">Weekly starting reserve (%)</Text>
								<Input
									aria-label="Weekly starting reserve (%)"
									size="sm"
									type="number"
									min={0}
									max={100}
									step="any"
									required
									disabled={busy}
									value={value}
									aria-invalid={invalid}
									aria-describedby={feedback}
									onChange={(event) => {
										setNotice("");
										if (!conflict) reset();
										setDraft({
											revision: draft?.revision ?? revision,
											value: event.target.value,
										});
									}}
								/>
							</label>
							<Button size="sm" type="submit" disabled={disabled}>
								{busy ? "Saving…" : "Save"}
							</Button>
							<Button
								size="sm"
								variant="secondary"
								type="button"
								disabled={busy || !draft}
								onClick={() => {
									reset();
									setDraft(null);
									setNotice("Edit canceled.");
								}}
							>
								Cancel
							</Button>
						</SettingsForm>
						<div
							id={feedback}
							role="status"
							className="type-tedix-caption empty:hidden"
						>
							{message}
						</div>
					</>
				) : (
					<Text tone="secondary">
						Only an organization owner can change the reserve.
					</Text>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
