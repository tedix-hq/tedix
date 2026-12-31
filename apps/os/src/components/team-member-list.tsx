import type { Member } from "@tedix/api-contract/schemas/organization";
import {
	MemberActionsMenu,
	MemberActivityCell,
	MemberAvatar,
	MemberIdentityCell,
	MemberStatusBadge,
	OlderInvitationDetails,
	olderInvitationAge,
	roleLabel,
} from "@/components/team-member-cells";
import { Badge } from "@/components/kumo/badge";
import { MEMBERS_PAGE_SIZE } from "@/lib/query-options/admin";
import { Pagination } from "@/components/kumo/pagination";
import { Collection } from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";

export function TeamMemberList({
	members,
	canManage,
	showActivity,
	identityEmail,
	onAudit,
	onIdentify,
	onInviteAgain,
	onRemove,
	sendingInvitation,
	page,
	onPageChange,
	total,
}: {
	members: Member[];
	canManage: boolean;
	showActivity: boolean;
	identityEmail: string;
	onAudit: (member: Member, trigger: HTMLElement | null) => void;
	onIdentify: (member: Member) => void;
	onInviteAgain: (member: Member) => void;
	onRemove: (member: Member) => void;
	sendingInvitation: boolean;
	page: number;
	onPageChange: (page: number) => void;
	total: number;
}) {
	const normalizedIdentityEmail = identityEmail.trim().toLowerCase();
	const isCurrentUser = (member: Member) =>
		normalizedIdentityEmail.length > 0 &&
		member.email.toLowerCase() === normalizedIdentityEmail;
	const now = Date.now();
	const olderInvitationDetails = (member: Member, canEditMember: boolean) => {
		const days =
			canEditMember && showActivity ? olderInvitationAge(member, now) : null;
		return days === null ? null : (
			<OlderInvitationDetails
				member={member}
				days={days}
				sendingInvitation={sendingInvitation}
				onInviteAgain={onInviteAgain}
				onRemove={onRemove}
			/>
		);
	};

	return (
		<>
			<div className="hidden @min-[42rem]:block">
				<Table aria-label="Team members" className="w-full table-fixed">
					<TableHeader>
						<TableRow>
							<TableHead>Member</TableHead>
							<TableHead className="w-28">Status</TableHead>
							<TableHead className="w-28">Role</TableHead>
							{showActivity && (
								<TableHead className={canManage ? "w-48" : "w-36"}>
									Activity
								</TableHead>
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
							const invitationDetails = olderInvitationDetails(
								member,
								canEditMember,
							);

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
										<Badge variant="secondary">{roleLabel(member.role)}</Badge>
									</TableCell>
									{showActivity && (
										<TableCell className="whitespace-normal text-kumo-subtle">
											{invitationDetails ?? (
												<MemberActivityCell member={member} />
											)}
										</TableCell>
									)}
									<TableCell>
										<MemberActionsMenu
											member={member}
											canEditMember={canEditMember}
											invitationActionsInline={invitationDetails !== null}
											sendingInvitation={sendingInvitation}
											onAudit={onAudit}
											onIdentify={onIdentify}
											onInviteAgain={onInviteAgain}
											onRemove={onRemove}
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
				className="@min-[42rem]:hidden"
			>
				{members.map((member) => {
					const self = isCurrentUser(member);
					const canEditMember = canManage && member.role !== "owner" && !self;
					const invitationDetails = olderInvitationDetails(
						member,
						canEditMember,
					);

					return (
						<li
							className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 py-3 first:pt-0 last:pb-0"
							key={member.id}
						>
							<MemberAvatar member={member} className="shrink-0" />
							<MemberIdentityCell member={member} self={self} compact={true} />
							<MemberActionsMenu
								member={member}
								canEditMember={canEditMember}
								invitationActionsInline={invitationDetails !== null}
								sendingInvitation={sendingInvitation}
								onAudit={onAudit}
								onIdentify={onIdentify}
								onInviteAgain={onInviteAgain}
								onRemove={onRemove}
							/>

							<div className="col-span-2 col-start-2 flex min-w-0 flex-wrap items-center gap-2">
								<MemberStatusBadge status={member.status} />
								<Badge variant="secondary">{roleLabel(member.role)}</Badge>
								{showActivity && !invitationDetails && (
									<MemberActivityCell member={member} compact />
								)}
							</div>
							{invitationDetails && (
								<div className="col-span-2 col-start-2">
									{invitationDetails}
								</div>
							)}
						</li>
					);
				})}
			</Collection>

			{total > 0 ? (
				<Pagination
					className="mt-4 flex-col items-stretch gap-3 border-t pt-4 sm:flex-row sm:items-center"
					page={page}
					perPage={MEMBERS_PAGE_SIZE}
					totalCount={total}
					setPage={onPageChange}
				>
					<Pagination.Info />
					<Pagination.Controls controls="simple" />
				</Pagination>
			) : null}
		</>
	);
}
