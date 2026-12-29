import { useQuery } from "@tanstack/react-query";
import type { SkillReportDelivery } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { useState } from "react";
import { Input } from "@/components/kumo/input";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { activeWorkspacesQueryOptions } from "@/lib/query-options/workspaces";

export function useReportRecipients(
	workspaceId: string,
	tediId: string | null | undefined,
	open: boolean,
) {
	const [search, setSearch] = useState("");
	const query = useQuery({
		...osQuery.skills.listReportRecipients.queryOptions({
			input: {
				workspaceId,
				tediId: tediId ?? "",
				...(search.trim() ? { search: search.trim() } : {}),
			},
		}),
		enabled: open && !!workspaceId && !!tediId,
	});
	return { query, search, setSearch };
}

const RUN_HISTORY = "history";

export function SkillReportDeliveryFields({
	value,
	onChange,
	recipients,
	open,
	required,
	disabled,
	lockWorkspace,
}: {
	value: SkillReportDelivery | null;
	onChange: (delivery: SkillReportDelivery | null) => void;
	recipients: ReturnType<typeof useReportRecipients>;
	open: boolean;
	required?: boolean;
	lockWorkspace?: boolean;
	disabled: boolean;
}) {
	const [workspaceSearch, setWorkspaceSearch] = useState("");
	const [recipientNames, setRecipientNames] = useState<Record<string, string>>(
		{},
	);
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(workspaceSearch.trim() || undefined),
		enabled: open,
	});
	const selectedIds = value?.recipientIds ?? [];
	const choices = new Map(
		(recipients.query.data?.items ?? []).map(({ id, name }) => [id, name]),
	);
	for (const id of selectedIds)
		if (!choices.has(id))
			choices.set(id, recipientNames[id] ?? `Saved recipient (${id})`);
	const targets = (workspaces.data?.items ?? []).map((row) => ({
		value: row.id,
		label: `${row.name} · new document each run`,
	}));
	if (
		value?.workspaceId &&
		!targets.some((target) => target.value === value.workspaceId)
	)
		targets.push({ value: value.workspaceId, label: "Saved workspace" });
	return (
		<div className="grid gap-2">
			{!lockWorkspace ? (
				<Input
					label="Find a workspace"
					value={workspaceSearch}
					onChange={(event) => setWorkspaceSearch(event.target.value)}
					disabled={disabled}
				/>
			) : null}
			<KumoSelect<string>
				label="Save result to"
				value={
					value ? value.workspaceId || null : required ? null : RUN_HISTORY
				}
				items={
					required
						? targets
						: [{ value: RUN_HISTORY, label: "Run history only" }, ...targets]
				}
				placeholder="Choose a workspace"
				loading={workspaces.isFetching}
				disabled={disabled || lockWorkspace}
				onValueChange={(workspaceId) => {
					if (!workspaceId || workspaceId === value?.workspaceId) return;
					recipients.setSearch("");
					onChange(
						workspaceId === RUN_HISTORY
							? null
							: { workspaceId, recipientIds: [] },
					);
				}}
			/>
			{workspaces.isError ? (
				<Text role="label" tone="error">
					{errorMessage(workspaces.error, "Could not load workspaces.")}
				</Text>
			) : null}
			{value?.workspaceId ? (
				<>
					<Text role="label" tone="secondary">
						Each run saves a new document. You can notify up to 20 people who
						can already read this workspace.
					</Text>
					<Input
						label="Find a recipient"
						value={recipients.search}
						onChange={(event) => recipients.setSearch(event.target.value)}
						disabled={disabled}
					/>
					<KumoSelect<string, true>
						label="Notify people (optional)"
						multiple
						value={selectedIds}
						items={[...choices].map(([id, name]) => ({
							value: id,
							label: name,
						}))}
						loading={recipients.query.isFetching}
						disabled={disabled || !recipients.query.isSuccess}
						onValueChange={(recipientIds) => {
							if (recipientIds.length > 20) return;
							setRecipientNames(Object.fromEntries(choices));
							onChange({ ...value, recipientIds });
						}}
					/>
					{recipients.query.isError ? (
						<Text role="label" tone="error">
							{errorMessage(
								recipients.query.error,
								"Could not check who can receive the report.",
							)}
						</Text>
					) : null}
				</>
			) : null}
		</div>
	);
}
