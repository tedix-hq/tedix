import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	MEMORY_POLICY_FIELDS,
	type MemoryPolicyField,
	type MemoryPolicyLayer,
	type MemoryPolicyOverrides,
	type MemoryPolicySource,
} from "@tedix/api-contract/schemas/memory-policy";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { formatDateTime } from "@/lib/time";
import { Button } from "./kumo/button";
import { Input } from "./kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";
import {
	cleaned,
	FieldEditor,
	FIELDS,
	show,
} from "./workspace-memory-policy-fields";

const SOURCE: Record<MemoryPolicySource, string> = {
	platform: "Tedix default",
	organization: "Organization",
	workspace: "This workspace",
	tedi: "Tedi",
};

export function WorkspaceMemoryPolicy({
	workspaceId,
}: {
	workspaceId: string;
}) {
	const queryClient = useQueryClient();
	const [layer, setLayer] = useState<MemoryPolicyLayer>("workspace");
	const [tediId, setTediId] = useState<string>();
	const tedis = useQuery(
		osQuery.tedis.list.queryOptions({ input: { limit: 100 } }),
	);
	const options = osQuery.osWorkspaces.workspaces.readMemoryPolicy.queryOptions(
		{ input: { workspaceId, ...(tediId ? { tediId } : {}) } },
	);
	const policy = useQuery(options);
	const current = policy.data?.layers.find((entry) => entry.layer === layer);
	const [draft, setDraft] = useState<Record<string, unknown>>({});
	const [summary, setSummary] = useState("");
	useEffect(() => {
		setDraft({ ...current?.overrides });
		setSummary("");
	}, [current?.layer, current?.scopeId, current?.revision]);
	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: osQuery.osWorkspaces.workspaces.readMemoryPolicy.key(),
		});
	const target = {
		workspaceId,
		layer,
		...(tediId ? { tediId } : {}),
		expectedRevision: current?.revision ?? 0,
	};
	const save = useMutation({
		mutationFn: () =>
			osApi.osWorkspaces.workspaces.saveMemoryPolicy({
				...target,
				overrides: cleaned(draft as MemoryPolicyOverrides),
				...(summary.trim() ? { changeSummary: summary.trim() } : {}),
			}),
		onSettled: refresh,
	});
	const rollback = useMutation({
		mutationFn: (revisionId: string) =>
			osApi.osWorkspaces.workspaces.rollbackMemoryPolicy({
				...target,
				revisionId,
			}),
		onSettled: refresh,
	});
	const error = save.error ?? rollback.error;
	if (policy.isError)
		return (
			<div role="alert">
				Could not load the memory rules.{" "}
				<Button size="sm" onClick={() => void policy.refetch()}>
					Try again
				</Button>
			</div>
		);
	if (policy.isPending) return <ListSkeleton rows={3} />;
	if (!policy.data || !current)
		return <p role="status">These rules are not available.</p>;
	const { effective, sources, defaults } = policy.data;
	const editable = current.canEdit;
	const changed =
		JSON.stringify(cleaned(draft as MemoryPolicyOverrides)) !==
		JSON.stringify(current.overrides);
	return (
		<div className="grid gap-3 pt-2">
			<p className="text-kumo-subtle">
				These rules decide what tedis may remember. Tedix sets the starting
				values; your organization, this workspace or one tedi can change them.
				Only the workspace owner can turn on automatic learning.
			</p>
			<div className="flex flex-wrap items-center gap-2">
				<span>Rules for</span>
				<Select
					value={layer === "tedi" ? `tedi:${tediId}` : layer}
					onValueChange={(next) => {
						const value = String(next);
						if (value.startsWith("tedi:")) {
							setLayer("tedi");
							setTediId(value.slice(5));
						} else {
							setLayer(value as MemoryPolicyLayer);
							setTediId(undefined);
						}
					}}
				>
					<SelectTrigger aria-label="Rules for" size="sm">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="organization">Organization</SelectItem>
						<SelectItem value="workspace">This workspace</SelectItem>
						{(tedis.data?.data ?? []).map((tedi) => (
							<SelectItem key={tedi.id} value={`tedi:${tedi.id}`}>
								Tedi: {tedi.displayName || tedi.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<span className="text-kumo-subtle">
					{editable ? "" : "You can view these rules but not change them."}
				</span>
			</div>
			<ul className="grid gap-2">
				{MEMORY_POLICY_FIELDS.map((field) => {
					const set = field in draft;
					return (
						<li key={field} className="grid gap-1 rounded-lg bg-kumo-tint p-3">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<strong>{FIELDS[field].label}</strong>
								<span className="text-kumo-subtle">
									{show(field, effective[field])} ·{" "}
									{sources[field]?.map((source) => SOURCE[source]).join(" + ")}
								</span>
							</div>
							{FIELDS[field].hint && (
								<p className="text-kumo-subtle">{FIELDS[field].hint}</p>
							)}
							{editable &&
								(set ? (
									<div className="flex flex-wrap items-center gap-2">
										<div className="min-w-0 flex-1">
											<FieldEditor
												field={field}
												value={draft[field]}
												onChange={(value) =>
													setDraft((prior) => ({ ...prior, [field]: value }))
												}
											/>
										</div>
										<Button
											size="sm"
											variant="outline"
											onClick={() =>
												setDraft(({ [field]: _removed, ...rest }) => rest)
											}
										>
											Use the default
										</Button>
									</div>
								) : (
									<div>
										<Button
											size="sm"
											variant="outline"
											onClick={() =>
												setDraft((prior) => ({
													...prior,
													[field]:
														field === "extraExclusions"
															? []
															: (effective[field] ?? defaults[field]),
												}))
											}
										>
											Change
										</Button>
									</div>
								))}
						</li>
					);
				})}
			</ul>
			{editable && (
				<div className="grid gap-2">
					<Input
						size="sm"
						aria-label="What changed"
						placeholder="What changed (optional)"
						maxLength={300}
						value={summary}
						onChange={(event) => setSummary(event.target.value)}
					/>
					<div className="flex gap-2">
						<Button
							size="sm"
							disabled={!changed || save.isPending}
							onClick={() => save.mutate()}
						>
							Save
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={!changed || save.isPending}
							onClick={() => setDraft({ ...current.overrides })}
						>
							Discard changes
						</Button>
					</div>
				</div>
			)}
			{error && (
				<p role="alert">
					{errorMessage(error, "Could not save the memory rules.")}
				</p>
			)}
			<details>
				<summary>Earlier versions</summary>
				{current.history.length === 0 ? (
					<p className="text-kumo-subtle">No changes yet.</p>
				) : (
					<ul className="grid gap-2 pt-2">
						{current.history.map((revision) => (
							<li
								key={revision.revisionId}
								className="grid gap-1 rounded-lg bg-kumo-tint p-3"
							>
								<p>
									<strong>{formatDateTime(revision.createdAt)}</strong> by{" "}
									{revision.createdBy}
									{revision.revision === current.revision
										? " · in use now"
										: ""}
								</p>
								{revision.changeSummary && <p>{revision.changeSummary}</p>}
								<p className="break-words text-kumo-subtle">
									{Object.keys(revision.overrides).length
										? Object.entries(revision.overrides)
												.map(
													([field, value]) =>
														`${FIELDS[field as MemoryPolicyField].label}: ${show(field as MemoryPolicyField, value)}`,
												)
												.join(" · ")
										: "Uses the default for everything."}
								</p>
								{editable && revision.revision !== current.revision && (
									<div>
										<Button
											size="sm"
											variant="outline"
											disabled={rollback.isPending}
											onClick={() => rollback.mutate(revision.revisionId)}
										>
											Restore this version
										</Button>
									</div>
								)}
							</li>
						))}
					</ul>
				)}
			</details>
		</div>
	);
}
