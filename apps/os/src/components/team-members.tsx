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

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	Member,
	MemberRole,
	MemberStatus,
} from "@tedix/api-contract/schemas/organization";
import {
	ASSIGNABLE_ROLES,
	type Permission,
	ROLE_METADATA,
} from "@tedix/auth/rbac";
import {
	ArrowsClockwise,
	DotsThree,
	ShieldCheck,
	Trash,
	UserPlus,
	Users,
} from "@phosphor-icons/react";
import {
	useContext,
	useState,
	type ClipboardEvent,
	type ComponentPropsWithoutRef,
	type KeyboardEvent,
} from "react";
import * as z from "zod";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { EntityAvatar } from "@/shared/entity-avatar";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Combobox } from "@/components/kumo/combobox";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Loader } from "@/components/kumo/loader";
import { Pagination } from "@/components/kumo/pagination";
import { Collection } from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { ListSkeleton } from "@/components/list-skeleton";
import { Label } from "@/components/kumo/label";
import { MEMBER_ROLE_FILTERS, MEMBER_STATUS_FILTERS } from "@/lib/team-tabs";
import { cn } from "@/lib/utils";
import { errorMessage } from "@/lib/orpc-error";
import { Text } from "@/components/kumo/text";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { MembershipReconciliationSummary } from "@/components/membership-reconciliation-summary";
import { MemberAccessDialog } from "@/components/member-access-dialog";
import {
	MemberIdentityDialog,
	memberIdentityLabel,
} from "@/components/member-identity-dialog";
import { osApi } from "@/lib/api";
import {
	MEMBERS_PAGE_SIZE,
	membersListQueryOptions,
} from "@/lib/query-options/admin";
import { osQueryKeys } from "@/lib/os-query-options";
import { useOsFormattingPreferences } from "@/lib/format";
import { normalizeD1Timestamp, relativeTime } from "@/lib/time";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { useOsIdentity } from "@/lib/use-os-identity";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Assignable roles minus `owner`: ownership transfer is not a role change.
 * Sourced from the canonical `ASSIGNABLE_ROLES` so a new tenant role appears
 * here without an edit, and a platform role structurally cannot.
 */
const MANAGEABLE_ROLES = ASSIGNABLE_ROLES.filter(
	(role): role is Exclude<MemberRole, "owner"> => role !== "owner",
);

export const roleLabel = (role: MemberRole): string =>
	ROLE_METADATA[role].label;

const MAX_INVITE_RECIPIENTS = 20;

const inviteEmailSchema = z.email("Enter a valid email address.");

/** Split pasted or typed recipient text without silently dropping invalid entries. */
function parseInviteRecipients(
	value: string,
	existing: readonly string[] = [],
): {
	recipients: string[];
	invalid: string[];
	overflow: number;
	unresolved: string[];
} {
	const recipients = [...existing];
	const known = new Set(existing);
	const invalid: string[] = [];
	const unresolved: string[] = [];
	let overflow = 0;
	for (const token of value.split(/[\s,;]+/)) {
		const email = token.trim().toLowerCase();
		if (!email || known.has(email)) continue;
		if (!inviteEmailSchema.safeParse(email).success) {
			invalid.push(token.trim());
			unresolved.push(token.trim());
			continue;
		}
		if (recipients.length >= MAX_INVITE_RECIPIENTS) {
			overflow += 1;
			unresolved.push(token.trim());
			continue;
		}
		known.add(email);
		recipients.push(email);
	}
	return { recipients, invalid, overflow, unresolved };
}

/**
 * The same avatar the Tedis tab draws: a tedi-backed member shares its tedi's
 * image and palette, a person shows their profile picture, an external agent's
 * brand mark sits on a light tile so a bare glyph stays visible, and anyone
 * without an image falls back to initials.
 */
function MemberAvatar({
	member,
	className,
}: {
	member: Pick<
		Member,
		"id" | "name" | "email" | "avatarUrl" | "tediId" | "kind"
	>;
	className?: string;
}) {
	const displayName = member.name?.trim() || member.email;
	return (
		<EntityAvatar
			id={member.tediId ?? member.id}
			name={displayName}
			kind={member.tediId ? "tedi" : "person"}
			image={member.avatarUrl}
			imageFit={member.kind === "external_agent" ? "contain" : "cover"}
			alt={displayName}
			className={className}
		/>
	);
}

function memberActivityLabel(
	member: Pick<Member, "status" | "invitedAt" | "lastActiveAt">,
): string {
	if (member.status === "invited") {
		return member.invitedAt
			? `Invited ${relativeTime(normalizeD1Timestamp(member.invitedAt))}`
			: "Invited";
	}
	return member.lastActiveAt
		? `Active ${relativeTime(normalizeD1Timestamp(member.lastActiveAt))}`
		: "No recent activity";
}

function MemberStatusBadge({ status }: { status: Member["status"] }) {
	if (status === "active") return <Badge variant="success">Active</Badge>;
	if (status === "invited") return <Badge variant="secondary">Invited</Badge>;
	if (status === "deactivated") {
		return <Badge variant="error">Deactivated</Badge>;
	}
	return <Badge variant="outline">Unknown</Badge>;
}

async function inviteRecipientsSequentially(
	emails: readonly string[],
	invite: (email: string) => Promise<Member>,
): Promise<{ invited: Member[]; errors: Record<string, string> }> {
	const invited: Member[] = [];
	const errors: Record<string, string> = {};
	for (const email of emails) {
		try {
			invited.push(await invite(email));
		} catch (error) {
			const detail = errorMessage(error, "The request did not complete.");
			errors[email] =
				`Unable to confirm this invitation. ${detail} Check the refreshed member list before retrying.`;
		}
	}
	return { invited, errors };
}

function MemberActionsMenu({
	member,
	canEditMember,
	onAudit,
	onIdentify,
	onRemove,
}: {
	member: Member;
	canEditMember: boolean;
	onAudit: (member: Member) => void;
	onIdentify: (member: Member) => void;
	onRemove: (member: Member) => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						aria-label={`Actions for ${member.email}`}
						size="icon-sm"
						variant="ghost"
					/>
				}
			>
				<DotsThree className="size-4" weight="bold" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuItem onClick={() => onAudit(member)}>
					<ShieldCheck className="size-4" />
					View access
				</DropdownMenuItem>
				{canEditMember && member.status === "active" ? (
					<DropdownMenuItem onClick={() => onIdentify(member)}>
						Edit identity
					</DropdownMenuItem>
				) : null}
				{canEditMember ? (
					<DropdownMenuItem
						onClick={() => onRemove(member)}
						variant="destructive"
					>
						<Trash className="size-4" />
						Remove member
					</DropdownMenuItem>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function MemberRoleControl({
	member,
	canEditMember,
	pending,
	onRoleChange,
}: {
	member: Member;
	canEditMember: boolean;
	pending: boolean;
	onRoleChange: (memberId: string, role: MemberRole) => void;
}) {
	return canEditMember ? (
		<Select
			disabled={pending}
			onValueChange={(value) => {
				if (!value || value === member.role) return;
				onRoleChange(member.id, value as MemberRole);
			}}
			value={member.role}
		>
			<SelectTrigger
				aria-label={`Role for ${member.email}`}
				className="w-32"
				size="sm"
			>
				<SelectValue>{roleLabel(member.role)}</SelectValue>
			</SelectTrigger>
			<SelectContent>
				{MANAGEABLE_ROLES.map((role) => (
					<SelectItem key={role} value={role}>
						{roleLabel(role)}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	) : (
		<Badge variant="secondary">{roleLabel(member.role)}</Badge>
	);
}

function MemberIdentityCell({
	member,
	self,
	compact,
}: {
	member: Member;
	self: boolean;
	compact: boolean;
}) {
	return (
		<div className="min-w-0">
			<div className="flex items-center gap-2">
				<Text as={compact ? "h3" : "span"} role="body" weight="medium" truncate>
					{memberIdentityLabel(member)}
				</Text>
				{self ? (
					<Badge className="shrink-0" variant="outline">
						You
					</Badge>
				) : null}
			</div>
			{member.name ? (
				<Text
					role="label"
					tone="secondary"
					className={compact ? "mt-0.5" : undefined}
					truncate
				>
					{member.email}
				</Text>
			) : null}
		</div>
	);
}

function MemberActivityCell({
	member,
	compact = false,
}: {
	member: Member;
	compact?: boolean;
}) {
	useOsFormattingPreferences();
	const activity = memberActivityLabel(member);
	return (
		<Text
			as="span"
			role={compact ? "label" : "body"}
			tone="secondary"
			className={compact ? "min-w-0 truncate" : undefined}
			aria-label={compact ? activity : undefined}
			title={compact ? activity : undefined}
		>
			{activity}
		</Text>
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

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

export type MemberFilters = { role?: MemberRole; status?: MemberStatus };

const STATUS_FILTER_LABELS: Record<MemberStatus, string> = {
	active: "Active",
	invited: "Invited",
	deactivated: "Deactivated",
};
const ALL = "all";

export function TeamMembersPanel({
	page,
	onPageChange,
	filters = {},
	onFiltersChange,
}: {
	filters?: MemberFilters;
	onFiltersChange?: (filters: MemberFilters) => void;
	/** 1-based page from the route's validated search — never component state. */
	page: number;
	onPageChange: (page: number) => void;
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

	return (
		<TeamMembersPanelBody
			canManage={context.data.authority.permissions.includes("team:manage")}
			showActivity
			identityEmail={identity.email}
			isPersonalOrg={context.data.organization.type === "personal"}
			onPageChange={onPageChange}
			organizationId={context.data.organization.id}
			page={page}
			filters={filters}
			onFiltersChange={onFiltersChange ?? (() => {})}
		/>
	);
}

function TeamMembersPanelBody({
	organizationId,
	canManage,
	showActivity,
	isPersonalOrg,
	identityEmail,
	page,
	onPageChange,
	filters,
	onFiltersChange,
}: {
	filters: MemberFilters;
	onFiltersChange: (filters: MemberFilters) => void;
	organizationId: string;
	canManage: boolean;
	showActivity: boolean;
	isPersonalOrg: boolean;
	identityEmail: string;
	page: number;
	onPageChange: (page: number) => void;
}) {
	const queryClient = useQueryClient();
	const offset = (page - 1) * MEMBERS_PAGE_SIZE;
	const [showInvite, setShowInvite] = useState(false);
	const [memberToRemove, setMemberToRemove] = useState<Member | null>(null);
	const [memberToAudit, setMemberToAudit] = useState<Member | null>(null);
	const [memberToIdentify, setMemberToIdentify] = useState<Member | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const membersQuery = useQuery({
		...membersListQueryOptions({
			organizationId,
			limit: MEMBERS_PAGE_SIZE,
			offset,
			...(filters.role ? { role: filters.role } : {}),
			...(filters.status ? { status: filters.status } : {}),
		}),
		staleTime: 30_000,
	});

	function invalidateMembers() {
		return Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.members() }),
			queryClient.invalidateQueries({ queryKey: osQueryKeys.member() }),
		]);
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
			setMemberToAudit(null);
			setNotice(`Updated permissions for ${result.data.email}`);
		},
	});

	const roleMutation = useMutation({
		mutationFn: ({ memberId, role }: { memberId: string; role: MemberRole }) =>
			osApi.members.updateMemberRole({ organizationId, memberId, role }),
		onSuccess: async ({ data: updated }) => {
			await invalidateMembers();
			setNotice(`${updated.email} is now ${roleLabel(updated.role)}`);
		},
	});

	const removeMutation = useMutation({
		mutationFn: (member: Member) =>
			osApi.members.removeMember({ organizationId, memberId: member.id }),
		onSuccess: async (_result, member) => {
			setMemberToRemove(null);
			await invalidateMembers();
			setNotice(`${member.email} was removed from the team`);
		},
	});

	if (membersQuery.isPending) return <MembersPanelPending />;
	if (membersQuery.isError) {
		return (
			<LoadError
				title="The member list is unavailable"
				error={membersQuery.error}
				onRetry={() => {
					void membersQuery.refetch();
				}}
				retrying={membersQuery.isFetching}
			/>
		);
	}

	const data = membersQuery.data;
	const members = data.data;
	const filtered = Boolean(filters.role || filters.status);
	const noMatches = filtered && members.length === 0;
	const normalizedIdentityEmail = identityEmail.trim().toLowerCase();
	const isCurrentUser = (member: Member) =>
		normalizedIdentityEmail.length > 0 &&
		member.email.toLowerCase() === normalizedIdentityEmail;
	const actionError = roleMutation.error ?? removeMutation.error;

	return (
		<>
			{canManage ? (
				<MembershipReconciliationSummary organizationId={organizationId} />
			) : null}
			<Card>
				<CardHeader>
					<CardTitle className="flex items-center gap-2">
						<Users className="size-5 text-kumo-subtle" />
						Members ({data.pagination.total})
					</CardTitle>
					<CardDescription>
						Roles control what each member can see and manage in this workspace.
					</CardDescription>
					<CardAction className="items-center gap-2">
						<Tooltip>
							<TooltipTrigger
								render={
									<Button
										aria-label="Refresh team members"
										disabled={membersQuery.isFetching}
										onClick={() => void membersQuery.refetch()}
										size="icon-sm"
										variant="ghost"
									/>
								}
							>
								{membersQuery.isFetching ? (
									<Loader size="sm" />
								) : (
									<ArrowsClockwise className="size-4" />
								)}
							</TooltipTrigger>
							<TooltipContent>Refresh members</TooltipContent>
						</Tooltip>
						{canManage ? (
							<Button
								disabled={isPersonalOrg}
								onClick={() => setShowInvite(true)}
								size="sm"
								title={
									isPersonalOrg
										? "Personal organizations do not support team invitations"
										: undefined
								}
							>
								<UserPlus className="size-4" />
								Invite member
							</Button>
						) : null}
					</CardAction>
				</CardHeader>
				<CardContent className="@container">
					{notice ? (
						<Text
							aria-live="polite"
							role="body"
							tone="secondary"
							className="mb-3"
						>
							{notice}
						</Text>
					) : null}
					{actionError ? (
						<Alert className="mb-3" variant="destructive">
							<AlertTitle>The last member action failed</AlertTitle>
							<AlertDescription>
								{errorMessage(actionError, "The request failed.")}
							</AlertDescription>
						</Alert>
					) : null}

					<div className="mb-3 flex flex-wrap items-center gap-2">
						<Select
							value={filters.role ?? ALL}
							onValueChange={(value) =>
								onFiltersChange({
									...filters,
									role:
										!value || value === ALL ? undefined : (value as MemberRole),
								})
							}
						>
							<SelectTrigger
								aria-label="Filter by role"
								className="w-40"
								size="sm"
							>
								<SelectValue>
									{filters.role ? roleLabel(filters.role) : "All roles"}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={ALL}>All roles</SelectItem>
								{MEMBER_ROLE_FILTERS.map((role) => (
									<SelectItem key={role} value={role}>
										{roleLabel(role)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Select
							value={filters.status ?? ALL}
							onValueChange={(value) =>
								onFiltersChange({
									...filters,
									status:
										!value || value === ALL
											? undefined
											: (value as MemberStatus),
								})
							}
						>
							<SelectTrigger
								aria-label="Filter by status"
								className="w-40"
								size="sm"
							>
								<SelectValue>
									{filters.status
										? STATUS_FILTER_LABELS[filters.status]
										: "All statuses"}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={ALL}>All statuses</SelectItem>
								{MEMBER_STATUS_FILTERS.map((status) => (
									<SelectItem key={status} value={status}>
										{STATUS_FILTER_LABELS[status]}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					{noMatches ? (
						<div className="flex flex-col items-center gap-3 py-8 text-center">
							<Text role="body" tone="secondary">
								No members match these filters
							</Text>
							<Button
								onClick={() => onFiltersChange({})}
								size="sm"
								variant="secondary"
							>
								Clear filters
							</Button>
						</div>
					) : null}

					<div
						className={cn("hidden @min-[42rem]:block", noMatches && "!hidden")}
					>
						<Table aria-label="Team members" className="w-full table-fixed">
							<TableHeader>
								<TableRow>
									<TableHead>Member</TableHead>
									<TableHead className="w-28">Status</TableHead>
									<TableHead className="w-40">Role</TableHead>
									{showActivity && (
										<TableHead className="w-36">Activity</TableHead>
									)}
									<TableHead className="w-14">
										<span className="sr-only">Actions</span>
									</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{members.map((member) => {
									const self = isCurrentUser(member);
									const canEditMember =
										canManage && member.role !== "owner" && !self;

									return (
										<TableRow key={member.id}>
											<TableCell>
												<div className="flex min-w-0 items-center gap-3">
													<MemberAvatar member={member} className="shrink-0" />
													<MemberIdentityCell
														member={member}
														self={self}
														compact={false}
													/>
												</div>
											</TableCell>
											<TableCell>
												<MemberStatusBadge status={member.status} />
											</TableCell>
											<TableCell>
												<MemberRoleControl
													member={member}
													canEditMember={canEditMember}
													pending={roleMutation.isPending}
													onRoleChange={(memberId, role) =>
														roleMutation.mutate({ memberId, role })
													}
												/>
											</TableCell>
											{showActivity && (
												<TableCell className="whitespace-normal text-kumo-subtle">
													<MemberActivityCell member={member} />
												</TableCell>
											)}
											<TableCell>
												<MemberActionsMenu
													member={member}
													canEditMember={canEditMember}
													onAudit={setMemberToAudit}
													onIdentify={setMemberToIdentify}
													onRemove={setMemberToRemove}
												/>
											</TableCell>
										</TableRow>
									);
								})}
							</TableBody>
						</Table>
					</div>

					<Collection
						appearance="inline"
						aria-label="Organization members"
						className={cn("@min-[42rem]:hidden", noMatches && "hidden")}
					>
						{members.map((member) => {
							const self = isCurrentUser(member);
							const canEditMember =
								canManage && member.role !== "owner" && !self;

							return (
								<li
									className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 py-3 first:pt-0 last:pb-0"
									key={member.id}
								>
									<MemberAvatar member={member} className="shrink-0" />
									<MemberIdentityCell
										member={member}
										self={self}
										compact={true}
									/>
									<MemberActionsMenu
										member={member}
										canEditMember={canEditMember}
										onAudit={setMemberToAudit}
										onIdentify={setMemberToIdentify}
										onRemove={setMemberToRemove}
									/>

									<div className="col-span-2 col-start-2 flex min-w-0 items-center justify-between gap-3">
										<div className="flex min-w-0 flex-wrap items-center gap-2">
											<MemberStatusBadge status={member.status} />
											{showActivity && (
												<MemberActivityCell member={member} compact />
											)}
										</div>
										<div className="shrink-0">
											<MemberRoleControl
												member={member}
												canEditMember={canEditMember}
												pending={roleMutation.isPending}
												onRoleChange={(memberId, role) =>
													roleMutation.mutate({ memberId, role })
												}
											/>
										</div>
									</div>
								</li>
							);
						})}
					</Collection>

					{data.pagination.total > 0 ? (
						<Pagination
							className="mt-4 flex-col items-stretch gap-3 border-t pt-4 sm:flex-row sm:items-center"
							page={page}
							perPage={MEMBERS_PAGE_SIZE}
							totalCount={data.pagination.total}
							setPage={onPageChange}
						>
							<Pagination.Info />
							<Pagination.Controls controls="simple" />
						</Pagination>
					) : null}
				</CardContent>
			</Card>

			{showInvite ? (
				<InviteMemberDialog
					organizationId={organizationId}
					onCancel={() => setShowInvite(false)}
					onSettled={async (members) => {
						await invalidateMembers();
						if (members.length > 0) {
							setNotice(
								members.length === 1
									? `Invitation created for ${members[0]?.email}`
									: `${members.length} invitations created`,
							);
						}
					}}
				/>
			) : null}

			<MemberAccessDialog
				canManage={canManage}
				error={permissionsMutation.error}
				isSaving={permissionsMutation.isPending}
				member={memberToAudit}
				organizationId={organizationId}
				onClose={() => {
					permissionsMutation.reset();
					setMemberToAudit(null);
				}}
				onSave={(memberId, permissions) =>
					permissionsMutation.mutate({ memberId, permissions })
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
					if (open) return;
					removeMutation.reset();
					setMemberToRemove(null);
				}}
				title="Remove team member?"
				description={`${memberToRemove?.email ?? ""} will lose access to this workspace. You can invite them again later.`}
				confirmLabel="Remove member"
				pendingLabel="Removing…"
				destructive
				isPending={removeMutation.isPending}
				confirmDisabled={!memberToRemove}
				error={removeMutation.isError ? removeMutation.error : undefined}
				onConfirm={() => {
					if (memberToRemove) removeMutation.mutate(memberToRemove);
				}}
			/>
		</>
	);
}

function InviteMemberDialog({
	organizationId,
	onSettled,
	onCancel,
}: {
	organizationId: string;
	onSettled: (members: Member[]) => void | Promise<void>;
	onCancel: () => void;
}) {
	const [draft, setDraft] = useState("");
	const [recipients, setRecipients] = useState<string[]>([]);
	const [role, setRole] = useState<Exclude<MemberRole, "owner">>("member");
	const [recipientErrors, setRecipientErrors] = useState<
		Record<string, string>
	>({});
	const [composerError, setComposerError] = useState<string | null>(null);

	const stage = (value: string): boolean => {
		const parsed = parseInviteRecipients(value, recipients);
		setRecipients(parsed.recipients);
		setDraft(parsed.unresolved.join(", "));
		if (parsed.invalid.length > 0) {
			setComposerError(
				`Check ${parsed.invalid.length === 1 ? "this address" : "these addresses"}: ${parsed.invalid.join(", ")}`,
			);
			return false;
		}
		if (parsed.overflow > 0) {
			setComposerError(
				`You can invite up to ${MAX_INVITE_RECIPIENTS} people at once.`,
			);
			return false;
		}
		setComposerError(null);
		return true;
	};

	const inviteMutation = useMutation({
		mutationFn: (emails: string[]) =>
			inviteRecipientsSequentially(emails, async (email) => {
				const { data } = await osApi.members.inviteMember({
					organizationId,
					email,
					role,
				});
				return data;
			}),
		onSuccess: async ({ invited, errors }) => {
			setRecipientErrors(errors);
			setRecipients((current) => current.filter((email) => email in errors));
			await onSettled(invited);
			if (Object.keys(errors).length === 0) onCancel();
		},
	});
	const submit = () => {
		const before = recipients;
		if (draft.trim() && !stage(draft)) return;
		const next = draft.trim()
			? parseInviteRecipients(draft, before).recipients
			: before;
		if (next.length === 0) {
			setComposerError("Add at least one email address.");
			return;
		}
		setRecipientErrors({});
		inviteMutation.mutate(next);
	};
	const handleComposerKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.nativeEvent.isComposing) return;
		if (event.key === "Enter" || event.key === "," || event.key === ";") {
			event.preventDefault();
			stage(draft);
		}
	};
	const handleComposerPaste = (event: ClipboardEvent<HTMLInputElement>) => {
		const pasted = event.clipboardData.getData("text");
		if (!/[\s,;]/.test(pasted)) return;
		event.preventDefault();
		const start = event.currentTarget.selectionStart ?? draft.length;
		const end = event.currentTarget.selectionEnd ?? start;
		stage(`${draft.slice(0, start)}${pasted}${draft.slice(end)}`);
	};
	const pending = inviteMutation.isPending;
	// Kumo forwards native input props here, but its public type lists only
	// the accessibility props for the label and description.
	const recipientInputProps = {
		id: "invite-recipients",
		autoComplete: "email",
		"aria-describedby": composerError
			? "invite-recipients-help invite-recipients-error"
			: "invite-recipients-help",
		"aria-errormessage": composerError ? "invite-recipients-error" : undefined,
		"aria-invalid": composerError ? true : undefined,
		disabled: pending || recipients.length >= MAX_INVITE_RECIPIENTS,
		onKeyDown: handleComposerKeyDown,
		onPaste: handleComposerPaste,
	} satisfies ComponentPropsWithoutRef<"input">;

	return (
		<Dialog open onOpenChange={(open) => !open && !pending && onCancel()}>
			<DialogContent size="lg">
				<DialogHeader>
					<DialogTitle>Invite team members</DialogTitle>
					<DialogDescription>
						Add up to {MAX_INVITE_RECIPIENTS} people and choose the access they
						should receive when they join this workspace.
					</DialogDescription>
				</DialogHeader>
				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						submit();
					}}
				>
					<div className="grid gap-2">
						<Label htmlFor="invite-recipients">Email addresses</Label>
						<Combobox<string, true>
							multiple
							open={false}
							disabled={pending}
							value={recipients}
							onValueChange={(next, details) => {
								if (pending || details.reason === "escape-key") return;
								setRecipients(next);
								setRecipientErrors((current) =>
									Object.fromEntries(
										Object.entries(current).filter(([email]) =>
											next.includes(email),
										),
									),
								);
							}}
							inputValue={draft}
							onInputValueChange={(text, details) => {
								if (details.reason === "input-change") setDraft(text);
							}}
						>
							<Combobox.TriggerMultipleWithInput
								{...recipientInputProps}
								placeholder="name@company.com"
								value={recipients}
								renderItem={(email: string) => (
									<Combobox.Chip key={email} removeLabel={`Remove ${email}`}>
										<Text
											as="span"
											tone={recipientErrors[email] ? "error" : undefined}
										>
											{email}
										</Text>
									</Combobox.Chip>
								)}
							/>
						</Combobox>
						<Text
							as="p"
							id="invite-recipients-help"
							role="label"
							tone="secondary"
							className="m-0"
						>
							Separate addresses with Enter, commas, spaces, or new lines.
						</Text>
					</div>
					<div className="grid gap-2">
						<Label htmlFor="invite-role">Role</Label>
						<Select
							value={role}
							onValueChange={(value) =>
								setRole(value as Exclude<MemberRole, "owner">)
							}
							disabled={pending}
						>
							<SelectTrigger id="invite-role">
								<SelectValue>{roleLabel(role)}</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{MANAGEABLE_ROLES.map((option) => (
									<SelectItem key={option} value={option}>
										{roleLabel(option)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Text as="p" role="label" tone="secondary" className="m-0">
							Admins can manage workspace settings. Members can create and
							configure resources. Viewers have read-only access.
						</Text>
					</div>
					{composerError ? (
						<Alert variant="destructive">
							<AlertTitle>Check the recipients</AlertTitle>
							<AlertDescription id="invite-recipients-error">
								{composerError}
							</AlertDescription>
						</Alert>
					) : null}
					{Object.entries(recipientErrors).map(([email, message]) => (
						<Alert key={email} variant="destructive">
							<AlertTitle>{`Invitation not confirmed for ${email}`}</AlertTitle>
							<AlertDescription>{message}</AlertDescription>
						</Alert>
					))}
					<DialogFooter>
						<Button
							disabled={pending}
							onClick={onCancel}
							type="button"
							variant="outline"
						>
							Cancel
						</Button>
						<Button disabled={pending} type="submit">
							{pending
								? "Creating…"
								: `Create ${recipients.length > 1 ? `${recipients.length} invitations` : "invitation"}`}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
