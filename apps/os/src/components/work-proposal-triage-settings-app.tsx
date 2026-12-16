import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	DEFAULT_WORK_PROPOSAL_TRIAGE_SETTINGS,
	WorkProposalTriageSettingsSchema,
	type WorkProposalTriageSettings,
} from "@tedix/api-contract/schemas/work-proposal-triage";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { LoadError } from "@/components/kumo/alert";
import { Input } from "@/components/kumo/input";
import { SectionTitle } from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { formatNumber } from "@/lib/format";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

const numericFields = [
	{
		key: "confidence",
		label: "Minimum confidence",
		min: 0.5,
		max: 1,
		step: 0.01,
	},
	{
		key: "duplicateSimilarity",
		label: "Minimum duplicate similarity",
		min: 0.8,
		max: 1,
		step: 0.01,
	},
	{
		key: "recentlyLandedDays",
		label: "Look back for completed duplicates (days)",
		min: 1,
		max: 90,
		step: 1,
	},
	{
		key: "digestMinutes",
		label: "Review digest interval (minutes)",
		min: 2,
		max: 1440,
		step: 1,
	},
	{
		key: "maxCostUsd",
		label: "Maximum proposed cost (USD, optional)",
		min: 0,
		max: 100_000,
		step: "any",
	},
	{
		key: "maxTokens",
		label: "Maximum proposed tokens (optional)",
		min: 0,
		max: 100_000_000,
		step: 1,
	},
] as const;

function SettingsFormSkeleton() {
	return (
		<div
			role="status"
			aria-busy="true"
			aria-label="Loading proposal settings"
			className="space-y-4"
		>
			<Skeleton className="h-5 w-64" />
			<div className="space-y-2">
				<span>Risk levels eligible for automatic acceptance</span>
				<div className="flex gap-4">
					<Skeleton className="h-5 w-20" />
					<Skeleton className="h-5 w-20" />
				</div>
			</div>
			<div className="space-y-2">
				<span>Work kinds eligible for automatic decisions</span>
				<div className="flex flex-wrap gap-4">
					{WorkItemKindSchema.options.map((kind) => (
						<Skeleton key={kind} className="h-5 w-20" />
					))}
				</div>
			</div>
			<div className="grid gap-3 sm:grid-cols-2">
				{numericFields.map(({ key, label }) => (
					<div key={key} className="grid gap-1">
						{label}
						<Skeleton className="h-9" />
					</div>
				))}
			</div>
			<Skeleton className="h-9 w-48" />
		</div>
	);
}

export function WorkProposalTriageSettingsApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const cache = useQueryClient();
	const organization = useQuery(
		osQuery.organizations.get.queryOptions({ input: { organizationId } }),
	);
	const [draft, setDraft] = useState<WorkProposalTriageSettings>();
	const policy = draft ?? {
		...DEFAULT_WORK_PROPOSAL_TRIAGE_SETTINGS,
		...organization.data?.metadata?.workProposalTriage,
	};
	const save = useMutation({
		mutationFn: (next: WorkProposalTriageSettings) =>
			osApi.organizations.update({
				organizationId,
				metadata: { workProposalTriage: next },
			}),
		onSuccess: async () => {
			await cache.invalidateQueries({ queryKey: osQuery.organizations.key() });
			setDraft(undefined);
		},
	});
	const update = (patch: Partial<WorkProposalTriageSettings>) => {
		save.reset();
		setDraft({ ...policy, ...patch });
	};
	const valid = WorkProposalTriageSettingsSchema.safeParse(policy);
	const invalidKeys = new Set(
		valid.success ? [] : valid.error.issues.map((issue) => issue.path[0]),
	);
	return (
		<section className="space-y-4" aria-label="Work proposal triage">
			<SectionTitle>Work proposal triage</SectionTitle>
			<p>
				Tedix reviews proposals and accepts eligible work for runners. High and
				critical risk proposals go to the owner for a decision.
			</p>
			{organization.isPending ? (
				<SettingsFormSkeleton />
			) : organization.isError ? (
				<LoadError
					title="Proposal settings unavailable"
					error={organization.error}
					onRetry={() => void organization.refetch()}
					retrying={organization.isFetching}
				/>
			) : (
				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (valid.success) save.mutate(valid.data);
					}}
				>
					<fieldset disabled={save.isPending} className="space-y-4">
						<Checkbox
							label="Judge proposals automatically"
							disabled={save.isPending}
							checked={policy.enabled}
							onCheckedChange={(checked) => update({ enabled: checked })}
						/>
						<fieldset className="space-y-2">
							<legend>Risk levels eligible for automatic acceptance</legend>
							{(["low", "medium"] as const).map((risk) => (
								<Checkbox
									key={risk}
									label={<span className="capitalize">{risk}</span>}
									className="mr-4"
									disabled={save.isPending}
									checked={policy.autoStartRisks.includes(risk)}
									onCheckedChange={(checked) =>
										update({
											autoStartRisks: checked
												? [...policy.autoStartRisks, risk]
												: policy.autoStartRisks.filter(
														(level) => level !== risk,
													),
										})
									}
								/>
							))}
						</fieldset>
						<fieldset className="space-y-2">
							<legend>Work kinds eligible for automatic decisions</legend>
							{WorkItemKindSchema.options.map((kind) => (
								<Checkbox
									key={kind}
									label={<span className="capitalize">{kind}</span>}
									className="mr-4"
									disabled={save.isPending}
									checked={policy.workKinds.includes(kind)}
									onCheckedChange={(checked) =>
										update({
											workKinds: checked
												? [...policy.workKinds, kind]
												: policy.workKinds.filter((value) => value !== kind),
										})
									}
								/>
							))}
						</fieldset>
						<div className="grid gap-3 sm:grid-cols-2">
							{numericFields.map(({ key, label, min, max, step }) => {
								const invalid = invalidKeys.has(key);
								const errorId = `triage-${key}-error`;
								const whole = step === 1;
								return (
									<label key={key} className="grid gap-1">
										{label}
										<Input
											type="number"
											min={min}
											max={max}
											step={step}
											aria-invalid={invalid}
											aria-describedby={invalid ? errorId : undefined}
											value={
												Number.isNaN(policy[key]) ? "" : (policy[key] ?? "")
											}
											onChange={(event) =>
												update({
													[key]:
														event.target.value === "" &&
														(key === "maxCostUsd" || key === "maxTokens")
															? null
															: event.target.valueAsNumber,
												})
											}
										/>
										{invalid ? (
											<span
												id={errorId}
												className="text-kumo-danger type-tedix-caption"
											>
												Enter {whole ? "a whole number" : "a number"} from{" "}
												{formatNumber(min)} to {formatNumber(max)}.
											</span>
										) : null}
									</label>
								);
							})}
						</div>
					</fieldset>
					<Button
						type="submit"
						disabled={!draft || !valid.success || save.isPending}
					>
						Save proposal settings
					</Button>
					{save.isError ? (
						<p role="alert">
							{errorMessage(
								save.error,
								"Proposal settings could not be saved.",
							)}
						</p>
					) : null}
					{save.isSuccess ? (
						<p role="status">Proposal settings saved.</p>
					) : null}
				</form>
			)}
		</section>
	);
}
