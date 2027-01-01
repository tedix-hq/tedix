/**
 * Team › Members
 *
 * Member management, backed by the same `members` oRPC contract. Descope tenant membership and
 * role synchronization stay server-side so the browser never needs a Descope
 * management credential.
 *
 * The organization id comes from the credential-resolved operational context —
 * never from the hostname or a path segment. Manage affordances (invite, role
 * change, permission overrides, removal) render only when the caller's
 * authority carries `team:manage`; the list itself is the `team:read` surface.
 * A verified agent session uses the organization its gateway session is bound
 * to and never gets manage affordances.
 */

import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { MemberRemovalPreviewItem } from "@tedix/api-contract/schemas/member-removal";
import type {
	RemovalSchedule,
	RemovalScheduleChange,
} from "@tedix/api-contract/schemas/member-removal";
import type {
	Member,
	MemberRole,
} from "@tedix/api-contract/schemas/organization";
import type { Permission } from "@tedix/auth/rbac-definitions";
import { ArrowsClockwise, UserPlus } from "@phosphor-icons/react";
import { useContext, useEffect, useRef, useState } from "react";
import {
	InviteMemberDialog,
	type SentInvitation,
} from "@/components/invite-member-dialog";
import { FreshLink } from "@/components/share-link-form";
import { roleLabel } from "@/components/team-member-cells";
import {
	TeamMemberFilters,
	type MemberFilters,
} from "@/components/team-member-filters";
import { TeamMemberRemovalList } from "@/components/team-member-removal-list";
import {
	removalScheduleKey,
	TeamRemovalSchedules,
} from "@/components/team-removal-schedules";
import { TeamMemberList } from "@/components/team-member-list";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { ListLayout, PageAction } from "@/components/kumo/page-shell";
import { KumoSelect } from "@/components/kumo/select";
import { ListNoMatches, ListEmpty } from "@/components/list-state";
import { Loader } from "@/components/kumo/loader";
import { ListSkeleton } from "@/components/list-skeleton";
import { errorMessage } from "@/lib/orpc-error";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { MembershipReconciliationSummary } from "@/components/membership-reconciliation-summary";
import { MemberAccessDialog } from "@/components/member-access-dialog";
import { MemberIdentityDialog } from "@/components/member-identity-dialog";
import { osApi } from "@/lib/api";
import {
	MEMBERS_PAGE_SIZE,
	membersListQueryOptions,
} from "@/lib/query-options/admin";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { formatNumber } from "@/lib/format";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { useOsIdentity } from "@/lib/use-os-identity";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const handoverLabels: Record<
	MemberRemovalPreviewItem["kind"],
	[singular: string, plural: string]
> = {
	task: ["Task", "tasks"],
	taskStewardship: ["Task stewardship", "task stewardship assignments"],
	workspace: ["Private workspace", "private workspaces"],
	file: ["File", "files"],
	tedi: ["Tedi", "tedis"],
	connection: ["Organization account", "organization accounts"],
	shareLink: ["Share link", "share links"],
	workspaceLink: ["Workspace share link", "workspace share links"],
	repeatingTask: ["Repeating task", "repeating tasks"],
};

function RemovalItems({
	title,
	items,
}: {
	title: string;
	items: MemberRemovalPreviewItem[];
}) {
	if (!items.length) return null;
	return (
		<section className="min-w-0 space-y-2">
			<Text as="h3" role="section">
				{title}
			</Text>
			<ul
				aria-label={title}
				className="divide-y divide-kumo-hairline rounded-lg bg-kumo-tint px-3"
			>
				{items.map((item) => {
					const [singular, plural] = handoverLabels[item.kind];
					return "hiddenCount" in item ? (
						<li key={item.kind} className="py-2">
							<Text role="body" tone="secondary">
								{formatNumber(item.hiddenCount)}{" "}
								{item.hiddenCount === 1 ? singular.toLowerCase() : plural}
								{" · Names hidden"}
							</Text>
						</li>
					) : (
						<li key={`${item.kind}:${item.id}`} className="py-2">
							<Text role="label" tone="secondary">
								{singular}
							</Text>
							<Text role="body" className="wrap-anywhere">
								{item.title}
							</Text>
						</li>
					);
				})}
			</ul>
		</section>
	);
}

function MembersPanelPending() {
	return (
		<Card aria-busy="true" aria-label="Loading members">
			<CardContent className="space-y-3">
				<ListSkeleton rows={3} rowClassName="h-16" />
			</CardContent>
		</Card>
	);
}

export function TeamMembersPanel({
	page,
	onPageChange,
	filters = {},
	onFiltersChange,
	inviting = false,
	onInviteClose,
}: {
	filters?: MemberFilters;
	onFiltersChange?: (filters: MemberFilters) => void;
	/** 1-based page from the route's validated search — never component state. */
	page: number;
	onPageChange: (page: number) => void;
	/** The link asked for the invite dialog; closing it clears the link. */
	inviting?: boolean;
	onInviteClose?: () => void;
}) {
	const context = useOsOperationalContext();
	const identity = useOsIdentity();
	const agent = useContext(OsIdentityContext);

	// A verified agent session has no member permissions. The OS answers its
	// member reads through the agent's own gateway grant and refuses every
	// member change, so it gets the list and View access without controls.
	if (agent?.agentSession && agent.agentOrganizationId)
		return (
			<TeamMembersPanelBody
				key={filters.q}
				canManage={false}
				showActivity={false}
				identityEmail=""
				isPersonalOrg={false}
				onPageChange={onPageChange}
				organizationId={agent.agentOrganizationId}
				page={page}
				filters={filters}
				onFiltersChange={onFiltersChange ?? (() => {})}
			/>
		);
	if (context.isPending) return <MembersPanelPending />;
	if (context.isError || !context.data) {
		return (
			<LoadError
				title="Membership is unavailable"
				error={context.error}
				onRetry={() => {
					void context.refetch();
				}}
				retrying={context.isFetching}
			/>
		);
	}

	if (!context.data.authority.permissions.includes("team:read")) {
		return (
			<Alert
				action={
					<Button
						variant="outline"
						size="sm"
						loading={context.isFetching}
						onClick={() => void context.refetch()}
					>
						Check access
					</Button>
				}
			>
				<AlertTitle>Member list restricted</AlertTitle>
				<AlertDescription>
					Ask an organization admin for permission to view team members.
				</AlertDescription>
			</Alert>
		);
	}

	return (
		<TeamMembersPanelBody
			key={filters.q}
			canManage={context.data.authority.permissions.includes("team:manage")}
			canViewRemovals={
				(context.data.authority.role === "owner" ||
					context.data.authority.role === "admin") &&
				context.data.authority.permissions.includes("team:manage")
			}
			showMembershipCheck={context.data.authority.permissions.includes(
				"platform:admin",
			)}
			showActivity
			identityEmail={identity.email}
			isPersonalOrg={context.data.organization.type === "personal"}
			onPageChange={onPageChange}
			organizationId={context.data.organization.id}
			page={page}
			filters={filters}
			onFiltersChange={onFiltersChange ?? (() => {})}
			inviting={inviting}
			onInviteClose={onInviteClose}
		/>
	);
}

function TeamMembersPanelBody({
	organizationId,
	canManage,
	canViewRemovals = false,
	showMembershipCheck = false,
	showActivity,
	isPersonalOrg,
	identityEmail,
	page,
	onPageChange,
	filters,
	onFiltersChange,
	inviting = false,
	onInviteClose,
}: {
	inviting?: boolean;
	onInviteClose?: () => void;
	filters: MemberFilters;
	onFiltersChange: (filters: MemberFilters) => void;
	organizationId: string;
	canManage: boolean;
	canViewRemovals?: boolean;
	showMembershipCheck?: boolean;
	showActivity: boolean;
	isPersonalOrg: boolean;
	identityEmail: string;
	page: number;
	onPageChange: (page: number) => void;
}) {
	const queryClient = useQueryClient();
	const offset = (page - 1) * MEMBERS_PAGE_SIZE;
	const [search, setSearch] = useState(filters.q ?? "");
	// Search when the typing pauses, not on every letter.
	const [searched, setSearched] = useState(search);
	useEffect(() => {
		const timer = window.setTimeout(() => setSearched(search.trim()), 250);
		return () => window.clearTimeout(timer);
	}, [search]);
	const [inviteClicked, setInviteClicked] = useState(false);
	const showInvite = !isPersonalOrg && (inviteClicked || inviting);
	const closeInvite = () => {
		setInviteClicked(false);
		if (inviting) onInviteClose?.();
	};
	const [memberToRemove, setMemberToRemove] = useState<Member | null>(null);
	const [newOwnerMemberId, setNewOwnerMemberId] = useState<string | null>(null);
	const [acceptedPartialInventory, setAcceptedPartialInventory] = useState<
		string | null
	>(null);
	const withdrawingInvitation = memberToRemove?.status === "invited";
	const removalPreview = useQuery({
		...osQuery.members.removalPreview.queryOptions({
			input: { organizationId, memberId: memberToRemove?.id ?? "" },
		}),
		enabled: Boolean(memberToRemove) && !withdrawingInvitation,
		retry: false,
		gcTime: 0,
		staleTime: 0,
	});
	const [scheduleReceipts, setScheduleReceipts] = useState<
		Record<string, RemovalSchedule>
	>({});
	const scheduleMutation = useMutation({
		mutationFn: ({
			memberId,
			change,
		}: {
			memberId: string;
			change: RemovalScheduleChange;
		}) =>
			osApi.members.changeRemovalSchedule({ organizationId, memberId, change }),
		onSuccess: async (result) => {
			setAcceptedPartialInventory(null);
			setScheduleReceipts((current) => ({
				...current,
				[removalScheduleKey(result)]: result,
			}));
			await removalPreview.refetch();
		},
	});
	const inventory = removalPreview.data;
	const repeatingTasks = new Map(Object.entries(scheduleReceipts));
	for (const task of inventory?.repeatingTaskDetails ?? []) {
		repeatingTasks.set(removalScheduleKey(task), task);
	}
	const uncheckedScheduleHosts = inventory?.uncheckedScheduleHosts ?? [];
	const hasUncheckedSchedules = uncheckedScheduleHosts.length > 0;
	const acceptUncheckedScheduleHosts =
		hasUncheckedSchedules &&
		acceptedPartialInventory === inventory?.reviewedInventory;
	const needsNewOwner =
		inventory && Object.values(inventory.counts).some((count) => count > 0);
	const [memberToAudit, setMemberToAudit] = useState<Member | null>(null);
	const [accessOpen, setAccessOpen] = useState(false);
	const accessOpener = useRef<HTMLElement | null>(null);
	const [memberToIdentify, setMemberToIdentify] = useState<Member | null>(null);
	const [notice, setNotice] = useState<{
		message: string;
		removedEmail?: string;
	} | null>(null);
	const [invitation, setInvitation] = useState<SentInvitation | null>(null);

	const showingRemovals = canViewRemovals && filters.status === "removed";
	const listInput = {
		organizationId,
		limit: MEMBERS_PAGE_SIZE,
		offset,
		...(filters.role ? { role: filters.role } : {}),
		...(searched ? { search: searched } : {}),
	};
	const membersQuery = useQuery({
		...membersListQueryOptions({
			...listInput,
			status: filters.status === "removed" ? undefined : filters.status,
		}),
		enabled: !showingRemovals,
		// Keep the list and the search box in place while the next match loads.
		placeholderData: keepPreviousData,
		staleTime: 30_000,
	});
	const removalHistory = useQuery({
		...osQuery.members.listRemovals.queryOptions({ input: listInput }),
		enabled: showingRemovals,
		placeholderData: keepPreviousData,
	});
	const listQuery = showingRemovals ? removalHistory : membersQuery;

	function invalidateMembers(options?: { throwOnError: boolean }) {
		return Promise.all([
			queryClient.invalidateQueries(
				{ queryKey: osQueryKeys.members() },
				options,
			),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.member() }),
			queryClient.invalidateQueries({
				queryKey: osQuery.members.listRemovals.key(),
			}),
		]);
	}

	/** One invitation shows its link, for when the email does not arrive. */
	function showInvitations(sent: SentInvitation[]) {
		const [only] = sent;
		const linked = sent.length === 1 && only?.inviteUrl ? only : null;
		setInvitation(linked);
		setNotice(
			linked || !only
				? null
				: {
						message:
							sent.length === 1
								? `Invitation sent to ${only.data.email}`
								: `${sent.length} invitations sent`,
					},
		);
	}

	const permissionsMutation = useMutation({
		mutationFn: (input: { memberId: string; permissions: Permission[] }) =>
			osApi.members.setMemberPermissions({
				organizationId,
				memberId: input.memberId,
				permissions: input.permissions,
			}),
		onSuccess: async (result) => {
			await invalidateMembers();
			setAccessOpen(false);
			setNotice({ message: `Updated permissions for ${result.data.email}` });
		},
	});

	const roleMutation = useMutation({
		mutationFn: ({ memberId, role }: { memberId: string; role: MemberRole }) =>
			osApi.members.updateMemberRole({ organizationId, memberId, role }),
		onSuccess: async ({ data: updated }) => {
			await invalidateMembers();
			setAccessOpen(false);
			setNotice({
				message: `${updated.email} is now ${roleLabel(updated.role)}`,
			});
		},
	});

	const inviteAgainMutation = useMutation({
		mutationFn: (member: Member) =>
			osApi.members.inviteMember({
				organizationId,
				email: member.email,
				role: member.role,
			}),
		onSuccess: async (sent) => {
			showInvitations([sent]);
			await invalidateMembers();
		},
	});

	const removeMutation = useMutation({
		mutationFn: ({
			member,
			recipient,
			reviewedInventory,
			acceptUncheckedScheduleHosts,
		}: {
			member: Member;
			recipient?: string;
			reviewedInventory?: string;
			acceptUncheckedScheduleHosts?: boolean;
		}) =>
			osApi.members.removeMember({
				organizationId,
				memberId: member.id,
				...(recipient ? { newOwnerMemberId: recipient } : {}),
				...(recipient || acceptUncheckedScheduleHosts
					? { reviewedInventory }
					: {}),
				...(acceptUncheckedScheduleHosts
					? { acceptUncheckedScheduleHosts }
					: {}),
			}),
		onError: () => {
			setAcceptedPartialInventory(null);
			if (!withdrawingInvitation) void removalPreview.refetch();
		},
		onSuccess: async (result, { member }) => {
			setMemberToRemove(null);
			await invalidateMembers();
			if (member.status === "invited") {
				setNotice({ message: `Invitation withdrawn for ${member.email}` });
				return;
			}
			setNotice({
				message: result.providerSyncPending
					? `${member.email} was removed from Tedix. Sign-in provider synchronization is pending.`
					: `${member.email} was removed from the team`,
				removedEmail: member.email,
			});
		},
	});

	const removedEmail = canViewRemovals ? notice?.removedEmail : undefined;
	const memberActionError = removeMutation.error ?? inviteAgainMutation.error;
	const total = listQuery.data?.pagination.total ?? 0;
	const lastPage = Math.ceil(total / MEMBERS_PAGE_SIZE);
	const needsPageCorrection =
		listQuery.isSuccess &&
		!listQuery.isFetching &&
		listQuery.data.data.length === 0 &&
		lastPage > 0 &&
		page > lastPage;

	useEffect(() => {
		if (needsPageCorrection) onPageChange(lastPage);
	}, [needsPageCorrection, lastPage, onPageChange]);

	if (listQuery.isPending || needsPageCorrection)
		return <MembersPanelPending />;
	if (listQuery.isLoadingError || (listQuery.isRefetchError && !showInvite)) {
		return (
			<LoadError
				title="The member list is unavailable"
				error={listQuery.error}
				onRetry={() => {
					void listQuery.refetch();
				}}
				retrying={listQuery.isFetching}
			/>
		);
	}

	const members = membersQuery.data?.data ?? [];
	const visibleFilters =
		filters.status === "removed" && !canViewRemovals
			? { ...filters, status: undefined }
			: filters;
	const filtered = Boolean(filters.role || visibleFilters.status || searched);
	const canEditAccess =
		canManage &&
		memberToAudit !== null &&
		memberToAudit.role !== "owner" &&
		memberToAudit.email.toLowerCase() !== identityEmail.trim().toLowerCase();

	return (
		<>
			<ListLayout
				toolbarProps={{
					className: "block lg:block",
				}}
				toolbar={
					<TeamMemberFilters
						total={
							listQuery.isPlaceholderData || search.trim() !== searched
								? undefined
								: total
						}
						search={search}
						onSearchChange={(value) => {
							setSearch(value);
							if (page > 1) onPageChange(1);
						}}
						filters={visibleFilters}
						onFiltersChange={onFiltersChange}
						canViewRemovals={canViewRemovals}
					>
						<div className="flex items-center gap-2">
							<Tooltip>
								<TooltipTrigger
									render={
										<Button
											aria-label="Refresh team members"
											disabled={listQuery.isFetching}
											onClick={() => void listQuery.refetch()}
											size="icon-sm"
											variant="ghost"
										/>
									}
								>
									{listQuery.isFetching ? (
										<Loader size="sm" />
									) : (
										<ArrowsClockwise className="size-4" />
									)}
								</TooltipTrigger>
								<TooltipContent>Refresh members</TooltipContent>
							</Tooltip>
							{canManage ? (
								<PageAction>
									<Button
										disabled={isPersonalOrg}
										onClick={() => setInviteClicked(true)}
										title={
											isPersonalOrg
												? "Personal organizations do not support team invitations"
												: undefined
										}
									>
										<UserPlus className="size-4" />
										Invite member
									</Button>
								</PageAction>
							) : null}
						</div>
					</TeamMemberFilters>
				}
			>
				<div className="@container">
					{notice ? (
						<div className="mb-3 flex flex-wrap items-center gap-2">
							<Text aria-live="polite" role="body" tone="secondary">
								{notice.message}
							</Text>
							{removedEmail && !showingRemovals ? (
								<Button
									size="sm"
									variant="outline"
									onClick={() => {
										setSearch(removedEmail);
										setSearched(removedEmail);
										onFiltersChange({
											q: removedEmail,
											status: "removed",
											role: undefined,
										});
									}}
								>
									Find removal record
								</Button>
							) : null}
						</div>
					) : null}
					{invitation?.inviteUrl ? (
						<div className="mb-3 max-w-xl" aria-live="polite">
							<FreshLink
								title={`Invitation sent to ${invitation.data.email}`}
								url={invitation.inviteUrl}
								note="No email after a few minutes? Send them this link. It works only for that address."
								onDismiss={() => setInvitation(null)}
							/>
						</div>
					) : null}
					{memberActionError ? (
						<Alert className="mb-3" variant="destructive">
							<AlertTitle>The last member action failed</AlertTitle>
							<AlertDescription>
								{errorMessage(memberActionError, "The request failed.")}
							</AlertDescription>
						</Alert>
					) : null}

					{showingRemovals ? (
						<TeamMemberRemovalList
							organizationId={organizationId}
							records={removalHistory.data?.data ?? []}
							page={page}
							total={total}
							onPageChange={onPageChange}
						/>
					) : members.length === 0 ? (
						filtered ? (
							<ListNoMatches
								title={
									filters.status === "invited" && !filters.role && !searched
										? "No pending invitations"
										: "No members match these filters"
								}
								description="Try another name, role or status."
								onClear={() => {
									setSearch("");
									setSearched("");
									onFiltersChange({
										q: undefined,
										role: undefined,
										status: undefined,
									});
								}}
							/>
						) : (
							<ListEmpty
								title="No members yet"
								description="New members will appear here."
							/>
						)
					) : (
						<TeamMemberList
							members={members}
							canManage={canManage}
							showActivity={showActivity}
							identityEmail={identityEmail}
							onAudit={(member, trigger) => {
								accessOpener.current = trigger;
								setMemberToAudit(member);
								setAccessOpen(true);
							}}
							onIdentify={setMemberToIdentify}
							onInviteAgain={(member) => inviteAgainMutation.mutate(member)}
							onRemove={(member) => {
								setNewOwnerMemberId(null);
								setAcceptedPartialInventory(null);
								removeMutation.reset();
								scheduleMutation.reset();
								setScheduleReceipts({});
								setMemberToRemove(member);
							}}
							sendingInvitation={inviteAgainMutation.isPending}
							page={page}
							onPageChange={onPageChange}
							total={total}
						/>
					)}
				</div>
			</ListLayout>
			{canManage && showMembershipCheck ? (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Membership check
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<MembershipReconciliationSummary organizationId={organizationId} />
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}

			{canManage ? (
				<InviteMemberDialog
					open={showInvite}
					organizationId={organizationId}
					onCancel={closeInvite}
					onSettled={async (sent) => {
						await invalidateMembers({ throwOnError: true });
						if (sent.length > 0) showInvitations(sent);
					}}
				/>
			) : null}

			<MemberAccessDialog
				canManage={canManage}
				error={permissionsMutation.error ?? roleMutation.error}
				isSaving={permissionsMutation.isPending || roleMutation.isPending}
				member={memberToAudit}
				open={accessOpen}
				opener={accessOpener}
				organizationId={organizationId}
				onClose={() => setAccessOpen(false)}
				onCloseComplete={() => {
					permissionsMutation.reset();
					roleMutation.reset();
					setMemberToAudit(null);
				}}
				onSave={(memberId, permissions) =>
					permissionsMutation.mutate({ memberId, permissions })
				}
				onRoleChange={
					canEditAccess
						? (memberId, role) => roleMutation.mutate({ memberId, role })
						: undefined
				}
			/>
			{memberToIdentify ? (
				<MemberIdentityDialog
					key={memberToIdentify.id}
					member={memberToIdentify}
					onClose={() => setMemberToIdentify(null)}
				/>
			) : null}

			<ConfirmDialog
				open={Boolean(memberToRemove)}
				onOpenChange={(open) => {
					if (open || scheduleMutation.isPending) return;
					removeMutation.reset();
					setMemberToRemove(null);
				}}
				title={
					withdrawingInvitation
						? "Withdraw invitation?"
						: "Remove from the organization?"
				}
				description={
					withdrawingInvitation
						? `The invitation for ${memberToRemove.email} will no longer work.`
						: `${memberToRemove?.name ?? memberToRemove?.email ?? ""} will lose access to this organization. Review the handover before removing them. Their work and files stay saved.`
				}
				confirmLabel={
					withdrawingInvitation
						? "Withdraw invitation"
						: needsNewOwner
							? "Hand over and remove"
							: "Remove member"
				}
				pendingLabel={withdrawingInvitation ? "Withdrawing…" : "Removing…"}
				destructive
				isPending={removeMutation.isPending}
				confirmDisabled={
					!memberToRemove ||
					scheduleMutation.isPending ||
					(!withdrawingInvitation &&
						(!inventory?.items ||
							removalPreview.isFetching ||
							removalPreview.isError ||
							inventory.blockedByRepeatingTasks ||
							(hasUncheckedSchedules && !acceptUncheckedScheduleHosts) ||
							(Boolean(needsNewOwner) &&
								!inventory.recipients.some(
									(recipient) => recipient.memberId === newOwnerMemberId,
								))))
				}
				error={removeMutation.isError ? removeMutation.error : undefined}
				onConfirm={() => {
					if (memberToRemove)
						removeMutation.mutate({
							member: memberToRemove,
							recipient: needsNewOwner
								? (newOwnerMemberId ?? undefined)
								: undefined,
							reviewedInventory: inventory?.reviewedInventory,
							acceptUncheckedScheduleHosts,
						});
				}}
			>
				{memberToRemove && !withdrawingInvitation && (
					<div className="grid gap-3" aria-busy={removalPreview.isFetching}>
						{removalPreview.isError ? (
							<LoadError
								title="Couldn’t check what this person owns"
								error={removalPreview.error}
								onRetry={() => void removalPreview.refetch()}
								retrying={removalPreview.isFetching}
							/>
						) : inventory?.items ? (
							<>
								<RemovalItems
									title="Transfers"
									items={inventory.items.transfers}
								/>
								<RemovalItems
									title="Needs a new account"
									items={inventory.items.needsAccount}
								/>
								{inventory.items.needsAccount.some(
									({ kind }) => kind === "connection",
								) && (
									<Text role="body" tone="secondary">
										Reconnect these organization accounts. Their ownership can
										still transfer.
									</Text>
								)}
								{!needsNewOwner && !hasUncheckedSchedules && (
									<Text role="body">Nothing needs to be handed over.</Text>
								)}
								{hasUncheckedSchedules && (
									<>
										<Alert>
											<AlertTitle>Could not be checked</AlertTitle>
											<AlertDescription>
												<ul className="list-disc pl-5 break-words">
													{uncheckedScheduleHosts.map(({ slug, reason }) => (
														<li key={slug}>
															{slug}: {reason}
														</li>
													))}
												</ul>
												Repeating tasks on these tedis may need follow-up after
												removal.
											</AlertDescription>
										</Alert>
										<Button
											variant="secondary"
											onClick={() => {
												setAcceptedPartialInventory(null);
												void removalPreview.refetch();
											}}
											disabled={
												removalPreview.isFetching || removeMutation.isPending
											}
										>
											Check again
										</Button>
										<Checkbox
											label="Continue without checking these tedis"
											checked={acceptUncheckedScheduleHosts}
											disabled={
												removalPreview.isFetching ||
												removeMutation.isPending ||
												inventory.blockedByRepeatingTasks
											}
											onCheckedChange={(checked) =>
												setAcceptedPartialInventory(
													checked ? inventory.reviewedInventory : null,
												)
											}
										/>
									</>
								)}
								{repeatingTasks.size > 0 && (
									<TeamRemovalSchedules
										key={memberToRemove.id}
										rows={[...repeatingTasks.values()]}
										busy={
											scheduleMutation.isPending ||
											removalPreview.isFetching ||
											removeMutation.isPending
										}
										error={scheduleMutation.error}
										onChange={(change) =>
											scheduleMutation.mutate({
												memberId: memberToRemove.id,
												change,
											})
										}
									/>
								)}
								{inventory.blockedByRepeatingTasks &&
									repeatingTasks.size === 0 && (
										<Alert>
											<AlertDescription>
												Some repeating tasks still need attention. Check the
												inventory again.
											</AlertDescription>
										</Alert>
									)}
								{inventory.blockedByRepeatingTasks &&
									!hasUncheckedSchedules && (
										<Button
											variant="secondary"
											disabled={
												scheduleMutation.isPending ||
												removalPreview.isFetching ||
												removeMutation.isPending
											}
											onClick={() => void removalPreview.refetch()}
										>
											Check repeating tasks again
										</Button>
									)}
								{needsNewOwner && (
									<>
										<Text role="caption" tone="secondary">
											Private workspaces and their files stay private. Personal
											app accounts don’t move.
										</Text>
										{inventory.recipients.length > 0 ? (
											<KumoSelect<string>
												label="New owner"
												placeholder="Choose an active member"
												className="h-auto min-h-9 py-2"
												value={newOwnerMemberId}
												onValueChange={setNewOwnerMemberId}
												disabled={removeMutation.isPending}
												items={inventory.recipients.map((recipient) => ({
													value: recipient.memberId,
													label: (
														<span className="block wrap-anywhere whitespace-normal text-left">
															{recipient.name === recipient.email
																? recipient.email
																: `${recipient.name} (${recipient.email})`}
														</span>
													),
												}))}
											/>
										) : (
											<Text role="body">
												Add another active member before handing these things
												over.
											</Text>
										)}
									</>
								)}
							</>
						) : removalPreview.isFetching ? (
							<Text role="body">Checking what this person owns…</Text>
						) : (
							<LoadError
								title="The handover details are unavailable"
								onRetry={() => void removalPreview.refetch()}
							/>
						)}
					</div>
				)}
			</ConfirmDialog>
		</>
	);
}
