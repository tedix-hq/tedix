import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	MEMORY_POLICY_FIELDS,
	type MemoryPolicy,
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
import { Switch } from "./kumo/switch";
import { Textarea } from "./kumo/textarea";

type Kind = "number" | "boolean" | "dedup" | "list" | "text";

const FIELDS: Record<
	MemoryPolicyField,
	{ label: string; kind: Kind; hint?: string }
> = {
	retentionDays: {
		label: "Days a saved lesson stays in recall",
		kind: "number",
		hint: "Applies to lessons saved from now on.",
	},
	activeNoteLimit: {
		label: "Lessons in recall at once",
		kind: "number",
		hint: "Lowering it removes nothing; new lessons wait until there is room.",
	},
	digestDays: { label: "Days shown in the change digest", kind: "number" },
	digestLimit: { label: "Changes shown in the digest", kind: "number" },
	learnFromRunReports: {
		label: "Learn from finished runs",
		kind: "boolean",
		hint: "Any layer can turn this off for the layers below it.",
	},
	learnFromOwnerChat: {
		label: "Learn from “Remember for this workspace”",
		kind: "boolean",
		hint: "Any layer can turn this off for the layers below it.",
	},
	reviewRunReports: {
		label: "Review run lessons, even in Automatic",
		kind: "boolean",
		hint: "Any layer can require review.",
	},
	reviewOwnerChat: {
		label: "Review chat decisions, even in Automatic",
		kind: "boolean",
		hint: "Any layer can require review.",
	},
	consolidationDays: {
		label: "Renew a repeated lesson after (days, 0 = never)",
		kind: "number",
	},
	minLessonChars: { label: "Shortest lesson (characters)", kind: "number" },
	maxLessonChars: { label: "Longest lesson (characters)", kind: "number" },
	resultExcerptChars: {
		label: "Run result a lesson must quote from (characters)",
		kind: "number",
	},
	extraExclusions: {
		label: "Extra words that keep a lesson out",
		kind: "list",
		hint: "One per line. Added to the platform's list and to other layers; stored lessons that match leave recall but are not deleted.",
	},
	dedupStrategy: { label: "Treat as a duplicate", kind: "dedup" },
	extractionGuidance: {
		label: "Guidance for suggested lessons",
		kind: "text",
		hint: "Shown to the agent as data when it suggests a lesson from a run.",
	},
};

const DEDUP: Record<MemoryPolicy["dedupStrategy"], string> = {
	topic: "Same topic",
	topic_or_wording: "Same topic or wording",
	similar_wording: "Same topic or similar wording",
};

const SOURCE: Record<MemoryPolicySource, string> = {
	platform: "Platform default",
	organization: "Organization",
	workspace: "This workspace",
	tedi: "Tedi",
};

function show(field: MemoryPolicyField, value: unknown) {
	if (field === "dedupStrategy")
		return DEDUP[value as MemoryPolicy["dedupStrategy"]];
	if (typeof value === "boolean") return value ? "Yes" : "No";
	if (Array.isArray(value)) return value.length ? value.join(", ") : "None";
	if (value === "") return "None";
	return String(value);
}

function FieldEditor({
	field,
	value,
	onChange,
}: {
	field: MemoryPolicyField;
	value: unknown;
	onChange: (value: unknown) => void;
}) {
	const { kind, label } = FIELDS[field];
	if (kind === "boolean")
		return (
			<Switch
				size="sm"
				aria-label={label}
				checked={Boolean(value)}
				onCheckedChange={(next) => onChange(next)}
			/>
		);
	if (kind === "dedup")
		return (
			<Select value={String(value)} onValueChange={(next) => onChange(next)}>
				<SelectTrigger aria-label={label} size="sm">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{Object.entries(DEDUP).map(([key, text]) => (
						<SelectItem key={key} value={key}>
							{text}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		);
	if (kind === "list" || kind === "text")
		return (
			<Textarea
				aria-label={label}
				rows={3}
				maxLength={kind === "text" ? 600 : 2000}
				value={Array.isArray(value) ? value.join("\n") : String(value ?? "")}
				onChange={(event) =>
					onChange(
						kind === "list"
							? event.target.value.split("\n").map((term) => term.trimStart())
							: event.target.value,
					)
				}
			/>
		);
	return (
		<Input
			size="sm"
			type="number"
			aria-label={label}
			value={String(value ?? "")}
			onChange={(event) =>
				onChange(event.target.value === "" ? "" : Number(event.target.value))
			}
		/>
	);
}

/** Remove blank exclusion lines before a save. */
function cleaned(draft: MemoryPolicyOverrides): MemoryPolicyOverrides {
	return draft.extraExclusions
		? {
				...draft,
				extraExclusions: draft.extraExclusions
					.map((term) => term.trim())
					.filter(Boolean),
			}
		: draft;
}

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
				Could not load the memory policy.{" "}
				<Button size="sm" onClick={() => void policy.refetch()}>
					Retry
				</Button>
			</div>
		);
	if (policy.isPending) return <ListSkeleton rows={3} />;
	if (!policy.data || !current)
		return <p role="status">This layer is unavailable.</p>;
	const { effective, sources, defaults } = policy.data;
	const editable = current.canEdit;
	const changed =
		JSON.stringify(cleaned(draft as MemoryPolicyOverrides)) !==
		JSON.stringify(current.overrides);
	return (
		<div className="grid gap-3 pt-2">
			<p className="text-kumo-subtle">
				Platform defaults apply unless the organization, this workspace or a
				tedi changes them; a tedi's setting applies to its own work. Turning on
				Automatic still needs the workspace owner.
			</p>
			<div className="flex flex-wrap items-center gap-2">
				<span>Change settings for</span>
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
					<SelectTrigger aria-label="Policy layer" size="sm">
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
					Revision {current.revision}
					{editable ? "" : " · view only"}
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
											Reset to inherited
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
											Set here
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
							Save as revision {current.revision + 1}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={!changed || save.isPending}
							onClick={() => setDraft({ ...current.overrides })}
						>
							Discard
						</Button>
					</div>
				</div>
			)}
			{error && (
				<p role="alert">
					{errorMessage(error, "Could not save the memory policy.")}
				</p>
			)}
			<details>
				<summary>History of this layer</summary>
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
									<strong>Revision {revision.revision}</strong> ·{" "}
									{formatDateTime(revision.createdAt)} by {revision.createdBy}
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
										: "Inherits every setting."}
								</p>
								{editable && revision.revision !== current.revision && (
									<div>
										<Button
											size="sm"
											variant="outline"
											disabled={rollback.isPending}
											onClick={() => rollback.mutate(revision.revisionId)}
										>
											Restore revision {revision.revision}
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
