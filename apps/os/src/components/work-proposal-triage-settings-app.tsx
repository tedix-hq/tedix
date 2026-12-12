import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	DEFAULT_WORK_PROPOSAL_TRIAGE_SETTINGS,
	WorkProposalTriageSettingsSchema,
	type WorkProposalTriageSettings,
} from "@tedix/api-contract/schemas/work-proposal-triage";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { SectionTitle } from "@/components/kumo/page";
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
	return (
		<section className="space-y-4" aria-label="Work proposal triage">
			<SectionTitle>Work proposal triage</SectionTitle>
			<p>
				Tedix reviews proposals and accepts eligible work for runners. High and
				critical risk proposals go to the owner for a decision.
			</p>
			{organization.isPending ? (
				<p>Loading proposal settings…</p>
			) : organization.isError ? (
				<p role="alert">Proposal settings could not be loaded.</p>
			) : (
				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (valid.success) save.mutate(valid.data);
					}}
				>
					<fieldset disabled={save.isPending} className="space-y-4">
						<label className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={policy.enabled}
								onChange={(event) => update({ enabled: event.target.checked })}
							/>
							Judge proposals automatically
						</label>
						<fieldset className="space-y-2">
							<legend>Risk levels eligible for automatic acceptance</legend>
							{(["low", "medium"] as const).map((risk) => (
								<label
									key={risk}
									className="mr-4 inline-flex items-center gap-2 capitalize"
								>
									<input
										type="checkbox"
										checked={policy.autoStartRisks.includes(risk)}
										onChange={(event) =>
											update({
												autoStartRisks: event.target.checked
													? [...policy.autoStartRisks, risk]
													: policy.autoStartRisks.filter(
															(level) => level !== risk,
														),
											})
										}
									/>
									{risk}
								</label>
							))}
						</fieldset>
						<fieldset className="space-y-2">
							<legend>Work kinds eligible for automatic decisions</legend>
							{WorkItemKindSchema.options.map((kind) => (
								<label
									key={kind}
									className="mr-4 inline-flex items-center gap-2 capitalize"
								>
									<input
										type="checkbox"
										checked={policy.workKinds.includes(kind)}
										onChange={(event) =>
											update({
												workKinds: event.target.checked
													? [...policy.workKinds, kind]
													: policy.workKinds.filter((value) => value !== kind),
											})
										}
									/>
									{kind}
								</label>
							))}
						</fieldset>
						<div className="grid gap-3 sm:grid-cols-2">
							{numericFields.map(({ key, label, min, max, step }) => (
								<label key={key} className="grid gap-1">
									{label}
									<Input
										type="number"
										min={min}
										max={max}
										step={step}
										value={Number.isNaN(policy[key]) ? "" : (policy[key] ?? "")}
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
								</label>
							))}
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
