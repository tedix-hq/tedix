import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { Label } from "@/components/kumo/label";
import { useMemo, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { memberDirectoryQueryOptions } from "@/lib/query-options/admin";
import { osQuery } from "@/lib/os-query-options";
import { skillDetailQueryOptions } from "@/lib/query-options/skills";
import { formatDateTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import {
	WorkspaceSkillDraftEditor,
	WorkspaceSkillDraftReview,
} from "./workspace-skill-draft-dialogs";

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
