import type {
	Member,
	MemberRole,
} from "@tedix/api-contract/schemas/organization";
import {
	MemberActionsMenu,
	MemberActivityCell,
	MemberAvatar,
	MemberIdentityCell,
	MemberRoleControl,
	MemberStatusBadge,
} from "@/components/team-member-cells";
import { MEMBERS_PAGE_SIZE } from "@/lib/query-options/admin";
import { Pagination } from "@/components/kumo/pagination";
import { Collection } from "@/components/kumo/page";
import { cn } from "@/lib/utils";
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
	noMatches,
	canManage,
	showActivity,
	identityEmail,
	rolePending,
	onRoleChange,
	onAudit,
	onIdentify,
	onRemove,
	page,
	onPageChange,
	total,
}: {
	members: Member[];
	noMatches: boolean;
	canManage: boolean;
	showActivity: boolean;
	identityEmail: string;
	rolePending: boolean;
	onRoleChange: (memberId: string, role: MemberRole) => void;
	onAudit: (member: Member, trigger: HTMLElement | null) => void;
	onIdentify: (member: Member) => void;
	onRemove: (member: Member) => void;
	page: number;
	onPageChange: (page: number) => void;
	total: number;
}) {
	const normalizedIdentityEmail = identityEmail.trim().toLowerCase();
	const isCurrentUser = (member: Member) =>
		normalizedIdentityEmail.length > 0 &&
		member.email.toLowerCase() === normalizedIdentityEmail;

	return (
		<>
			<div className={cn("hidden @min-[42rem]:block", noMatches && "!hidden")}>
				<Table aria-label="Team members" className="w-full table-fixed">
					<TableHeader>
						<TableRow>
							<TableHead>Member</TableHead>
							<TableHead className="w-28">Status</TableHead>
							<TableHead className="w-40">Role</TableHead>
							{showActivity && <TableHead className="w-36">Activity</TableHead>}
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
											pending={rolePending}
											onRoleChange={onRoleChange}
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
											onAudit={onAudit}
											onIdentify={onIdentify}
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
				className={cn("@min-[42rem]:hidden", noMatches && "hidden")}
			>
				{members.map((member) => {
					const self = isCurrentUser(member);
					const canEditMember = canManage && member.role !== "owner" && !self;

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
								onAudit={onAudit}
								onIdentify={onIdentify}
								onRemove={onRemove}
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
										pending={rolePending}
										onRoleChange={onRoleChange}
									/>
								</div>
							</div>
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
