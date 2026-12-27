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
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Input } from "@/components/kumo/input";
import { SettingsSection } from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Skeleton } from "@/components/kumo/skeleton";
import { Switch } from "@/components/kumo/switch";
import { formatNumber } from "@/lib/format";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { errorMessage } from "@/lib/orpc-error";

const numericFields = [
	{
		key: "confidence",
		label: "How sure Tedix must be (0.5 to 1)",
		min: 0.5,
		max: 1,
		step: 0.01,
	},
	{
		key: "duplicateSimilarity",
		label: "How alike two tasks must be to count as the same (0.8 to 1)",
		min: 0.8,
		max: 1,
		step: 0.01,
	},
	{
		key: "recentlyLandedDays",
		label: "Compare with tasks finished in the last (days)",
		min: 1,
		max: 90,
		step: 1,
	},
	{
		key: "digestMinutes",
		label: "Send a summary for review every (minutes)",
		min: 2,
		max: 1440,
		step: 1,
	},
	{
		key: "maxCostUsd",
		label: "Highest estimated cost (USD, optional)",
		min: 0,
		max: 100_000,
		step: "any",
	},
	{
		key: "maxTokens",
		label: "Highest estimated AI usage (tokens, optional)",
		min: 0,
		max: 100_000_000,
		step: 1,
	},
] as const;

const FIELD_LABEL_CLASS = "font-medium text-kumo-default type-tedix-body";

function SettingsFormSkeleton() {
	return (
		<div
			role="status"
			aria-busy="true"
			aria-label="Loading settings for suggested tasks"
			className="space-y-4"
		>
			<Skeleton className="h-5 w-64" />
			<div className="space-y-2">
				<span className={FIELD_LABEL_CLASS}>
					Accept automatically at these risk levels
				</span>
				<div className="flex gap-4">
					<Skeleton className="h-5 w-20" />
					<Skeleton className="h-5 w-20" />
				</div>
			</div>
			<div className="space-y-2">
				<span className={FIELD_LABEL_CLASS}>
					Decide automatically for these kinds of task
				</span>
				<div className="flex flex-wrap gap-4">
					{WorkItemKindSchema.options.map((kind) => (
						<Skeleton key={kind} className="h-5 w-20" />
					))}
				</div>
			</div>
			<div className="grid gap-4 sm:grid-cols-2">
				{numericFields.map(({ key, label }) => (
					<div key={key} className="grid gap-2">
						<span className={FIELD_LABEL_CLASS}>{label}</span>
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
		<SettingsSection
			aria-label="Suggested tasks"
			heading="Suggested tasks"
			description="People and agents can suggest tasks. Tedix checks each suggestion and can accept the safe ones so agents start on them. Suggestions with high or critical risk always go to the owner to decide."
		>
			{organization.isPending ? (
				<SettingsFormSkeleton />
			) : organization.isError ? (
				<LoadError
					title="Could not load the settings for suggested tasks"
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
						<SettingsRows>
							<SettingsRow title="Check suggested tasks automatically">
								<Switch
									aria-label="Check suggested tasks automatically"
									disabled={save.isPending}
									checked={policy.enabled}
									onCheckedChange={(checked) => update({ enabled: checked })}
								/>
							</SettingsRow>
						</SettingsRows>
						<fieldset>
							<legend className={`mb-2 ${FIELD_LABEL_CLASS}`}>
								Accept automatically at these risk levels
							</legend>
							<div className="flex flex-wrap gap-x-4 gap-y-2">
								{(["low", "medium"] as const).map((risk) => (
									<Checkbox
										key={risk}
										label={<span className="capitalize">{risk}</span>}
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
							</div>
						</fieldset>
						<fieldset>
							<legend className={`mb-2 ${FIELD_LABEL_CLASS}`}>
								Decide automatically for these kinds of task
							</legend>
							<div className="flex flex-wrap gap-x-4 gap-y-2">
								{WorkItemKindSchema.options.map((kind) => (
									<Checkbox
										key={kind}
										label={<span className="capitalize">{kind}</span>}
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
							</div>
						</fieldset>
						<div className="grid gap-4 sm:grid-cols-2">
							{numericFields.map(({ key, label, min, max, step }) => {
								const invalid = invalidKeys.has(key);
								const errorId = `triage-${key}-error`;
								const whole = step === 1;
								return (
									<label key={key} className="grid content-start gap-2">
										<span className={FIELD_LABEL_CLASS}>{label}</span>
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
					{save.isError ? (
						<Alert variant="destructive">
							<AlertDescription>
								{errorMessage(
									save.error,
									"Could not save the settings. Try again.",
								)}
							</AlertDescription>
						</Alert>
					) : null}
					<div className="flex flex-wrap items-center gap-2">
						<Button
							type="submit"
							disabled={!draft || !valid.success || save.isPending}
						>
							Save settings
						</Button>
						{save.isSuccess ? (
							<p role="status" className="text-kumo-subtle type-tedix-body">
								Settings saved.
							</p>
						) : null}
					</div>
				</form>
			)}
		</SettingsSection>
	);
}
