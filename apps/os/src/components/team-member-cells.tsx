import type {
	Member,
	MemberRole,
} from "@tedix/api-contract/schemas/organization";
import { ASSIGNABLE_ROLES, ROLE_METADATA } from "@tedix/auth/rbac-definitions";
import { isLocalSession } from "@/lib/local-inference";
import {
	DotsThree,
	PaperPlaneTilt,
	ShieldCheck,
	Trash,
} from "@phosphor-icons/react";
import { useRef } from "react";
import { EntityAvatar } from "@/shared/entity-avatar";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { memberIdentityLabel } from "@/components/member-identity-dialog";
import { formatNumber, useOsFormattingPreferences } from "@/lib/format";
import { normalizeD1Timestamp, relativeTime } from "@/lib/time";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";

/**
 * Assignable roles minus `owner`: ownership transfer is not a role change.
 * Sourced from the canonical `ASSIGNABLE_ROLES` so a new tenant role appears
 * here without an edit, and a platform role structurally cannot.
 */
export const MANAGEABLE_ROLES = ASSIGNABLE_ROLES.filter(
	(role): role is Exclude<MemberRole, "owner"> => role !== "owner",
);

export const roleLabel = (role: MemberRole): string =>
	ROLE_METADATA[role].label;

export function roleDescription(role: MemberRole): string {
	if (isLocalSession()) {
		if (role === "owner")
			return "Full control of the workspace and its members.";
		if (role === "admin") return "Manages the workspace.";
	}
	return ROLE_METADATA[role].description;
}

/**
 * The same avatar the Tedis tab draws: a tedi-backed member shares its tedi's
 * image and palette, a person shows their profile picture, an external agent's
 * brand mark sits on a light tile so a bare glyph stays visible, and anyone
 * without an image falls back to initials.
 */
export function MemberAvatar({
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
		: "Last active not recorded";
}

export function MemberStatusBadge({ status }: { status: Member["status"] }) {
	if (status === "active") return <Badge variant="success">Active</Badge>;
	if (status === "invited") return <Badge variant="secondary">Invited</Badge>;
	if (status === "left") return <Badge variant="secondary">Left</Badge>;
	if (status === "deactivated") {
		return <Badge variant="error">Deactivated</Badge>;
	}
	return <Badge variant="outline">Unknown</Badge>;
}

export function MemberActionsMenu({
	member,
	canEditMember,
	invitationActionsInline,
	sendingInvitation,
	onAudit,
	onIdentify,
	onInviteAgain,
	onRemove,
}: {
	member: Member;
	canEditMember: boolean;
	invitationActionsInline: boolean;
	sendingInvitation: boolean;
	onAudit: (member: Member, trigger: HTMLElement | null) => void;
	onIdentify: (member: Member) => void;
	onInviteAgain: (member: Member) => void;
	onRemove: (member: Member) => void;
}) {
	const trigger = useRef<HTMLButtonElement>(null);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						ref={trigger}
						aria-label={`Actions for ${member.email}`}
						size="icon-sm"
						variant="ghost"
					/>
				}
			>
				<DotsThree className="size-4" weight="bold" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuItem onClick={() => onAudit(member, trigger.current)}>
					<ShieldCheck className="size-4" />
					{canEditMember ? "Change role or access" : "View access"}
				</DropdownMenuItem>
				{canEditMember &&
				member.status === "invited" &&
				!invitationActionsInline ? (
					<DropdownMenuItem
						disabled={sendingInvitation}
						onClick={() => onInviteAgain(member)}
					>
						<PaperPlaneTilt className="size-4" />
						Send invitation again
					</DropdownMenuItem>
				) : null}
				{canEditMember && member.status === "active" ? (
					<DropdownMenuItem onClick={() => onIdentify(member)}>
						Edit identity
					</DropdownMenuItem>
				) : null}
				{canEditMember &&
				member.status !== "left" &&
				!invitationActionsInline ? (
					<DropdownMenuItem
						onClick={() => onRemove(member)}
						variant="destructive"
					>
						<Trash className="size-4" />
						{member.status === "invited"
							? "Withdraw invitation"
							: "Remove member"}
					</DropdownMenuItem>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function olderInvitationAge(member: Member, now: number): number | null {
	if (member.status !== "invited" || !member.invitedAt) return null;
	const invitedAt = Date.parse(normalizeD1Timestamp(member.invitedAt));
	const days = Math.floor((now - invitedAt) / 86_400_000);
	// Flag at the email link's seven-day window; the invitation stays open.
	return days >= 7 ? days : null;
}

export function OlderInvitationDetails({
	member,
	days,
	sendingInvitation,
	onInviteAgain,
	onRemove,
}: {
	member: Member;
	days: number;
	sendingInvitation: boolean;
	onInviteAgain: (member: Member) => void;
	onRemove: (member: Member) => void;
}) {
	useOsFormattingPreferences();
	return (
		<div className="flex flex-col items-start gap-2">
			<Badge variant="warning">
				Still open · {formatNumber(days)} days old
			</Badge>
			<div className="flex flex-wrap gap-1.5">
				<Button
					size="sm"
					variant="outline"
					aria-label={`Send again to ${member.email}`}
					disabled={sendingInvitation}
					onClick={() => onInviteAgain(member)}
				>
					Send again
				</Button>
				<Button
					size="sm"
					variant="ghost"
					aria-label={`Withdraw invitation for ${member.email}`}
					disabled={sendingInvitation}
					onClick={() => onRemove(member)}
				>
					Withdraw
				</Button>
			</div>
		</div>
	);
}

export function MemberIdentityCell({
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

export function MemberActivityCell({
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
