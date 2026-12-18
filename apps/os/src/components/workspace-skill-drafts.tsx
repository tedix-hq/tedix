import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { useEffect, useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { Input } from "@/components/kumo/input";
import { CodeBlock } from "@/components/kumo/code";
import { ListSkeleton } from "@/components/list-skeleton";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { SkillWorkflowDraftDialog } from "@/components/skill-draft-dialog";
import { osApi } from "@/lib/api";
import { errorDetails, errorMessage } from "@/lib/orpc-error";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import { formatDateTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function WorkspaceSkillDrafts({
	workspaceId,
	resource,
}: {
	workspaceId: string;
	resource: OsWorkspaceResource;
}) {
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
	const target = { workspaceId, resourceId: resource.id };
	const access = useQuery({
		...osQuery.skills.getWorkspaceDraftGrant.queryOptions({ input: target }),
		retry: false,
	});
	const history = useQuery({
		...osQuery.skills.listWorkspaceDraftProposals.queryOptions({
			input: target,
		}),
		retry: false,
	});
	const canManage =
		context.data?.authority.permissions.includes("team:manage") === true;
	const organizationId = context.data?.organization.id;
	const members = useInfiniteQuery({
		...memberDirectoryQueryOptions(organizationId ?? "", "active"),
		enabled: canManage && Boolean(organizationId),
	});
	const [memberId, setMemberId] = useState("");
	const memberOptions = useMemo(
		() => members.data?.pages.flatMap((page) => page.data) ?? [],
		[members.data],
	);
	const selectedMember = memberOptions.find((member) => member.id === memberId);
	const selectedAccess = useQuery({
		...osQuery.skills.getWorkspaceDraftGrant.queryOptions({
			input: { ...target, memberId },
		}),
		enabled: canManage && !!memberId,
		retry: false,
	});
	const [source, setSource] = useState<SkillEntry | null>(null);
	const [viewing, setViewing] = useState<string | null>(null);
	const load = useMutation({
		mutationFn: async () => {
			const result = await queryClient.fetchQuery({
				...skillDetailQueryOptions(resource.providerResourceId),
				staleTime: 0,
			});
			if (!result.entry)
				throw new Error(
					"The linked skill could not be loaded. Refresh this workspace and try again.",
				);
			return result;
		},
		onSuccess: (result) => {
			if (result.entry) setSource(result.entry);
		},
	});
	const grant = useMutation({
		mutationFn: (enabled: boolean) =>
			osApi.skills.setWorkspaceDraftGrant({
				...target,
				memberId,
				enabled,
				expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.skills.getWorkspaceDraftGrant.key(),
			}),
	});
	const allowed = access.data?.effective === true;
	return (
		<div className="mt-2 grid gap-2" data-workspace-skill-drafts>
			{access.isError ? (
				<LoadError
					title="Draft access could not be checked."
					error={access.error}
					onRetry={access.refetch}
					retrying={access.isFetching}
				/>
			) : (
				<Text as="p" role="label" tone="secondary" className="m-0">
					{allowed
						? "You can propose draft changes. An owner reviews them before use."
						: "An owner can allow draft changes to this skill in this workspace."}
				</Text>
			)}
			<Button
				loading={load.isPending}
				size="sm"
				variant="outline"
				disabled={!allowed || load.isPending}
				onClick={() => load.mutate()}
			>
				Propose changes
			</Button>
			{load.isError && (
				<LoadError
					title="The linked skill could not be loaded."
					error={load.error}
					onRetry={() => load.mutate()}
					retryDisabled={!allowed}
				/>
			)}
			{canManage && (
				<div className="grid gap-2">
					{(!members.isError || members.data) && (
						<Select
							value={memberId}
							onValueChange={(value) => {
								if (value) {
									setMemberId(value);
									grant.reset();
								}
							}}
						>
							<SelectTrigger aria-label={`Draft access for ${resource.name}`}>
								<SelectValue placeholder="Choose a member for draft access" />
							</SelectTrigger>
							<SelectContent>
								{memberOptions.map((member) => (
									<SelectItem key={member.id} value={member.id}>
										{member.name
											? `${member.name} · ${member.email}`
											: member.email}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					)}
					{members.isError ? (
						<LoadError
							title="Members could not be loaded"
							error={members.error}
							onRetry={() => {
								if (members.isFetchNextPageError) void members.fetchNextPage();
								else void members.refetch();
							}}
							retrying={members.isFetching}
						/>
					) : (
						members.hasNextPage && (
							<Button
								variant="ghost"
								size="sm"
								className="w-fit"
								disabled={members.isFetching}
								onClick={() => void members.fetchNextPage()}
							>
								{members.isFetchingNextPage
									? "Loading members…"
									: "Load more members"}
							</Button>
						)
					)}
					{memberId && (
						<div aria-label="Selected member draft access">
							<Text as="p" role="label">
								{selectedMember?.email} · {resource.name}
							</Text>
							{selectedAccess.isPending ? (
								<Skeleton className="h-5 w-36" aria-hidden />
							) : (
								<Text as="p" role="label" tone="secondary">
									{selectedAccess.isError
										? "Access could not be checked."
										: selectedAccess.data?.effective
											? "Draft access allowed."
											: "No current draft access."}
								</Text>
							)}
							{selectedAccess.data?.grant && (
								<Text as="p" role="label" tone="secondary">
									Skill: {resource.name} · Expires:{" "}
									<time dateTime={selectedAccess.data.grant.expiresAt}>
										{formatDateTime(
											new Date(selectedAccess.data.grant.expiresAt),
											{ dateStyle: "medium" },
										)}
									</time>
								</Text>
							)}
							{selectedAccess.isError && (
								<Button
									size="sm"
									variant="ghost"
									onClick={() => void selectedAccess.refetch()}
								>
									Retry member access
								</Button>
							)}
						</div>
					)}
					<div className="flex flex-wrap gap-2">
						<Button
							size="sm"
							variant="outline"
							disabled={!memberId || grant.isPending}
							onClick={() => grant.mutate(true)}
						>
							Allow drafts for 7 days
						</Button>
						<Button
							size="sm"
							variant="ghost"
							disabled={!memberId || grant.isPending}
							onClick={() => grant.mutate(false)}
						>
							Revoke draft access
						</Button>
					</div>
					{grant.isError && (
						<Text role="label" tone="error">
							{errorMessage(grant.error, "Draft access could not be updated.")}
						</Text>
					)}
					{grant.isSuccess &&
						grant.data.grant.memberId === memberId &&
						grant.data.grant.workspaceId === workspaceId &&
						grant.data.grant.resourceId === resource.id && (
							<Text role="label" tone="secondary">
								{grant.data.grant.enabled
									? "Draft access saved for this skill and workspace."
									: "Draft access revoked."}
							</Text>
						)}
				</div>
			)}
			{source && (
				<WorkspaceSkillDraftEditor
					workspaceId={workspaceId}
					resourceId={resource.id}
					source={source}
					close={() => setSource(null)}
				/>
			)}
			{history.isError && (
				<LoadError
					title="Saved drafts could not be loaded."
					help="Check again before creating another proposal."
					error={history.error}
					onRetry={history.refetch}
					retrying={history.isFetching}
				/>
			)}
			{history.data?.proposals.map((proposal) => (
				<Button
					key={proposal.id}
					size="sm"
					variant="ghost"
					onClick={() => setViewing(proposal.id)}
				>
					View {proposal.status === "withdrawn" ? "withdrawn" : "pending"} draft
					from v{proposal.sourceRevision} · {proposal.reason}
				</Button>
			))}
			{viewing && (
				<WorkspaceSkillDraftReview
					workspaceId={workspaceId}
					resourceId={resource.id}
					proposalId={viewing}
					close={() => setViewing(null)}
				/>
			)}
		</div>
	);
}

function WorkspaceSkillDraftEditor({
	workspaceId,
	resourceId,
	source,
	close,
}: {
	workspaceId: string;
	resourceId: string;
	source: SkillEntry;
	close: () => void;
}) {
	const [content, setContent] = useState(source.content);
	const [workflow, setWorkflow] = useState(
		source.files?.["scripts/workflow.ts"] ?? "",
	);
	const [reason, setReason] = useState("");
	const [requestId] = useState(() => crypto.randomUUID());
	const queryClient = useQueryClient();
	const propose = useMutation({
		mutationFn: () =>
			osApi.skills.proposeWorkspaceRevision({
				workspaceId,
				resourceId,
				requestId,
				expectedSourceRevision: source.revision,
				content,
				...(source.files?.["scripts/workflow.ts"] !== undefined
					? { files: { ...source.files, "scripts/workflow.ts": workflow } }
					: {}),
				reason,
			}),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.skills.listWorkspaceDraftProposals.key(),
			}),
	});
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent size="xl">
				<DialogHeader>
					<DialogTitle>Propose changes to {source.title}</DialogTitle>
					<DialogDescription>
						Based on version {source.revision}. Save a separate draft for owner
						review before use.
					</DialogDescription>
				</DialogHeader>
				{propose.isSuccess ? (
					<div className="grid gap-2">
						<Text>Your draft was saved. It needs owner review before use.</Text>
						<WorkspaceSkillDraftReviewBody
							workspaceId={workspaceId}
							resourceId={resourceId}
							proposalId={propose.data.proposal.id}
						/>
					</div>
				) : (
					<div className="grid max-h-[60vh] gap-3 overflow-y-auto">
						<Label className="grid gap-1 text-sm">
							Instructions
							<Textarea
								aria-label="Draft skill instructions"
								rows={10}
								value={content}
								maxLength={200_000}
								onChange={(event) => setContent(event.target.value)}
							/>
						</Label>
						{source.files?.["scripts/workflow.ts"] !== undefined && (
							<Label className="grid gap-1 text-sm">
								Automation source
								<Textarea
									aria-label="Draft automation source"
									rows={10}
									value={workflow}
									maxLength={500_000}
									onChange={(event) => setWorkflow(event.target.value)}
								/>
							</Label>
						)}
						<Label className="grid gap-1 text-sm">
							Why this change
							<Textarea
								aria-label="Draft change reason"
								rows={2}
								value={reason}
								maxLength={2000}
								onChange={(event) => setReason(event.target.value)}
							/>
						</Label>
						<Collapsible>
							<CollapsibleDefaultTrigger>
								Review changes from version {source.revision}
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent keepMounted>
								<DraftDiff base={source.content} next={content} />
								{source.files?.["scripts/workflow.ts"] !== undefined && (
									<DraftDiff
										base={source.files["scripts/workflow.ts"]}
										next={workflow}
									/>
								)}
							</CollapsibleDefaultContent>
						</Collapsible>
						{propose.isError && (
							<div role="alert" className="grid gap-1">
								<Text role="label" tone="error" className="m-0">
									The draft could not be saved:{" "}
									{errorMessage(propose.error, "Tedix gave no reason.")}
								</Text>
								{errorDetails(propose.error).map((line) => (
									<Text key={line} role="label" tone="error" className="m-0">
										{line}
									</Text>
								))}
							</div>
						)}
					</div>
				)}
				<DialogFooter>
					<Button variant="outline" onClick={close}>
						Close
					</Button>
					{!propose.isSuccess && (
						<Button
							loading={propose.isPending}
							disabled={
								propose.isPending || !content.trim() || reason.trim().length < 8
							}
							onClick={() => propose.mutate()}
						>
							Save draft for review
						</Button>
					)}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function workspaceSkillDraftDiff(base: string, next: string): string {
	if (base === next) return "No changes.";
	const before = base.split("\n"),
		after = next.split("\n");
	let prefix = 0,
		suffix = 0;
	while (
		prefix < before.length &&
		prefix < after.length &&
		before[prefix] === after[prefix]
	)
		prefix++;
	while (
		suffix < before.length - prefix &&
		suffix < after.length - prefix &&
		before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
	)
		suffix++;
	const lines = [
		...before.slice(Math.max(0, prefix - 2), prefix).map((line) => `  ${line}`),
		...before.slice(prefix, before.length - suffix).map((line) => `- ${line}`),
		...after.slice(prefix, after.length - suffix).map((line) => `+ ${line}`),
		...after
			.slice(after.length - suffix, after.length - suffix + 2)
			.map((line) => `  ${line}`),
	];
	return (
		lines.slice(0, 500).join("\n") +
		(lines.length > 500
			? "\n… Preview limited to 500 lines. Open the saved draft to read its full instructions and automation."
			: "")
	);
}

function DraftDiff({ base, next }: { base: string; next: string }) {
	return (
		<div className="max-h-72 min-w-0 overflow-auto" aria-label="Draft changes">
			<CodeBlock code={workspaceSkillDraftDiff(base, next)} lang="diff" />
		</div>
	);
}

function WorkspaceSkillDraftReview({
	close,
	...target
}: {
	workspaceId: string;
	resourceId: string;
	proposalId: string;
	close: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent size="xl">
				<DialogHeader>
					<DialogTitle>Saved draft proposal</DialogTitle>
					<DialogDescription>
						Review material only. It cannot run or change the live skill.
					</DialogDescription>
				</DialogHeader>
				<WorkspaceSkillDraftReviewBody {...target} />
				<DialogFooter>
					<Button onClick={close}>Close</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function WorkspaceSkillDraftReviewBody(target: {
	workspaceId: string;
	resourceId: string;
	proposalId: string;
}) {
	const queryClient = useQueryClient();
	const detail = useQuery({
		...osQuery.skills.getWorkspaceDraftProposal.queryOptions({ input: target }),
		retry: false,
	});
	const withdraw = useMutation({
		mutationFn: () => osApi.skills.withdrawWorkspaceDraftProposal(target),
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.skills.getWorkspaceDraftProposal.key(),
				}),
				queryClient.invalidateQueries({
					queryKey: osQuery.skills.listWorkspaceDraftProposals.key(),
				}),
			]),
	});
	const proposal = detail.data?.proposal;
	if (detail.isError && !proposal)
		return (
			<LoadError
				title="The saved draft could not be loaded."
				error={detail.error}
				onRetry={detail.refetch}
				retrying={detail.isFetching}
			/>
		);
	if (!proposal) return <ListSkeleton rows={3} rowClassName="h-6" />;
	return (
		<div className="grid max-h-[60vh] gap-3 overflow-y-auto">
			<Text>
				Base version {proposal.sourceRevision} ·{" "}
				{proposal.status === "withdrawn"
					? "Withdrawn; history retained"
					: "Pending owner review"}
			</Text>
			<Text>{proposal.reason}</Text>
			<Text role="label">Receipt: {proposal.id}</Text>
			<DraftDiff base={proposal.baseContent} next={proposal.content} />
			<Collapsible>
				<CollapsibleDefaultTrigger>
					Full proposed instructions
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					<CodeBlock code={proposal.content} lang="markdown" />
				</CollapsibleDefaultContent>
			</Collapsible>
			{proposal.files?.["scripts/workflow.ts"] !== undefined && (
				<>
					<Text role="label">Automation changes</Text>
					<DraftDiff
						base={proposal.baseFiles?.["scripts/workflow.ts"] ?? ""}
						next={proposal.files["scripts/workflow.ts"]}
					/>
					<Collapsible>
						<CollapsibleDefaultTrigger>
							Full proposed automation
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							<CodeBlock
								code={proposal.files["scripts/workflow.ts"]}
								lang="typescript"
							/>
						</CollapsibleDefaultContent>
					</Collapsible>
				</>
			)}
			{detail.data?.canWithdraw && (
				<Button
					size="sm"
					variant="outline"
					disabled={withdraw.isPending}
					onClick={() => withdraw.mutate()}
				>
					Withdraw my draft
				</Button>
			)}
			{withdraw.isError && (
				<Text role="label" tone="error">
					{errorMessage(withdraw.error)}
				</Text>
			)}
			{proposal.status === "pending" &&
			proposal.files?.["scripts/workflow.ts"] !== undefined ? (
				<WorkspaceDraftTestPath
					skillId={proposal.skillId}
					sourceRevision={proposal.sourceRevision}
					content={proposal.content}
					workflow={proposal.files["scripts/workflow.ts"]}
					reason={proposal.reason}
					proposalId={proposal.id}
				/>
			) : null}
		</div>
	);
}

/**
 * Owners and admins take a saved workspace draft down the same path as any
 * automation change: a testable draft on the skill's Versions page. Members
 * without that permission see nothing here; the owner review stays theirs.
 */
function WorkspaceDraftTestPath({
	skillId,
	sourceRevision,
	content,
	workflow,
	reason,
	proposalId,
}: {
	skillId: string;
	sourceRevision: number;
	content: string;
	workflow: string;
	reason: string;
	proposalId: string;
}) {
	const canManage = useCanManageTedis();
	const queryClient = useQueryClient();
	const [baseline, setBaseline] = useState<SkillEntry | null>(null);
	const load = useMutation({
		mutationFn: async () => {
			const result = await queryClient.fetchQuery({
				...skillDetailQueryOptions(skillId),
				staleTime: 0,
			});
			if (!result.entry)
				throw new Error("The linked skill could not be loaded.");
			if (result.entry.revision !== sourceRevision)
				throw new Error(
					"The linked skill changed. Ask the contributor to submit a draft based on the current version.",
				);
			return result.entry;
		},
		onSuccess: setBaseline,
	});
	if (!canManage) return null;
	return (
		<div className="grid gap-1">
			<Button
				loading={load.isPending}
				size="sm"
				variant="outline"
				disabled={load.isPending}
				onClick={() => load.mutate()}
			>
				Test and adopt this draft
			</Button>
			<Text role="label" tone="secondary" className="m-0">
				Creates a testable draft from this proposal on the skill's Versions
				page. Nothing changes until that draft passes its test and is adopted.
			</Text>
			{load.isError && (
				<Text role="label" tone="error">
					{errorMessage(load.error)}
				</Text>
			)}
			{baseline && (
				<SkillWorkflowDraftDialog
					baseline={baseline}
					seed={{
						content,
						workflow,
						reason: `${reason} (workspace draft ${proposalId})`,
						origin: "from a workspace draft",
					}}
					close={() => setBaseline(null)}
					afterSave={
						<Link href={`/skills/${skillId}/versions`} className="w-fit">
							Open Versions to test and adopt it
						</Link>
					}
				/>
			)}
		</div>
	);
}

export function WorkspaceSkillDraftPanel({
	workspaceId,
	resources,
}: {
	workspaceId: string;
	resources: OsWorkspaceResource[];
}) {
	const context = useOsOperationalContext();
	const queryClient = useQueryClient();
	const canManage =
		context.data?.authority.permissions.includes("team:manage") === true;
	const [search, setSearch] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const [skillId, setSkillId] = useState("");
	useEffect(() => {
		const timeout = window.setTimeout(() => setDebouncedSearch(search), 250);
		return () => window.clearTimeout(timeout);
	}, [search]);
	const skills = useQuery({
		...osQuery.skills.listByOrg.queryOptions({
			input: {
				summary: true,
				limit: 100,
				offset: 0,
				query: debouncedSearch || undefined,
			},
		}),
		enabled: canManage,
	});
	const available = (skills.data?.entries ?? []).filter(
		(skill) =>
			skill.lifecycleState !== "archived" &&
			!resources.some((resource) => resource.providerResourceId === skill.id),
	);
	const attach = useMutation({
		mutationFn: () => {
			const selected = available.find((skill) => skill.id === skillId);
			if (!selected) throw new Error("Choose an existing skill.");
			return osApi.osWorkspaces.resources.create({
				workspaceId,
				selection: {
					providerId: "tedix",
					connectionScope: "tenant",
					resourceType: "skill",
					providerResourceId: selected.id,
					name: selected.title,
					metadata: {},
					requiredScopes: [],
				},
			});
		},
		onSuccess: () => {
			setSkillId("");
			return queryClient.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			});
		},
	});
	if (!canManage && !resources.length) return null;
	return (
		<section className="grid gap-3" aria-label="Skill draft proposals">
			<SectionEyebrow title="Skill draft proposals" />
			{resources.map((resource) => (
				<Surface key={resource.id} className="p-3">
					<Text weight="semibold">{resource.name}</Text>
					<WorkspaceSkillDrafts workspaceId={workspaceId} resource={resource} />
				</Surface>
			))}
			{canManage && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Link an existing skill
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<div className="mt-2 grid gap-2">
							<Input
								aria-label="Find existing skill"
								placeholder="Find a skill by name or slug"
								value={search}
								onChange={(event) => {
									setSearch(event.target.value);
									setSkillId("");
								}}
							/>
							{skills.isError && (
								<LoadError
									title="Skills could not be loaded."
									error={skills.error}
									onRetry={skills.refetch}
									retrying={skills.isFetching}
								/>
							)}
							<Select
								disabled={search !== debouncedSearch}
								value={skillId}
								onValueChange={(value) => value && setSkillId(value)}
							>
								<SelectTrigger aria-label="Existing workspace skill">
									<SelectValue placeholder="Choose an existing skill" />
								</SelectTrigger>
								<SelectContent>
									{available.map((skill) => (
										<SelectItem key={skill.id} value={skill.id}>
											{skill.title} · {skill.slug} · v{skill.revision}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<Button
								size="sm"
								variant="outline"
								disabled={!skillId || attach.isPending}
								onClick={() => attach.mutate()}
							>
								Link selected skill
							</Button>
							{attach.isError && (
								<Text role="label" tone="error">
									{errorMessage(attach.error, "The skill could not be linked.")}
								</Text>
							)}
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</section>
	);
}
