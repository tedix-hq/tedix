import type {
	Member,
	MemberRole,
} from "@tedix/api-contract/schemas/organization";
import { ASSIGNABLE_ROLES, ROLE_METADATA } from "@tedix/auth/rbac";
import { DotsThree, ShieldCheck, Trash } from "@phosphor-icons/react";
import { useRef } from "react";
import { EntityAvatar } from "@/shared/entity-avatar";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { memberIdentityLabel } from "@/components/member-identity-dialog";
import { useOsFormattingPreferences } from "@/lib/format";
import { normalizeD1Timestamp, relativeTime } from "@/lib/time";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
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
		: "No recent activity";
}

export function MemberStatusBadge({ status }: { status: Member["status"] }) {
	if (status === "active") return <Badge variant="success">Active</Badge>;
	if (status === "invited") return <Badge variant="secondary">Invited</Badge>;
	if (status === "deactivated") {
		return <Badge variant="error">Deactivated</Badge>;
	}
	return <Badge variant="outline">Unknown</Badge>;
}

export function MemberActionsMenu({
	member,
	canEditMember,
	onAudit,
	onIdentify,
	onRemove,
}: {
	member: Member;
	canEditMember: boolean;
	onAudit: (member: Member, trigger: HTMLElement | null) => void;
	onIdentify: (member: Member) => void;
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

export function MemberRoleControl({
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
