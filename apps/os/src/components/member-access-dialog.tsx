/**
 * What one member can actually do.
 *
 * The Team page showed a role label and nothing else, so an administrator had
 * no way to answer "what does Admin let this person do?" without reading
 * `ROLE_PERMISSION_GRANTS` in the source. This renders that exact map — the one
 * every API guard evaluates — for a single member.
 *
 * Shows both sources the API evaluates for a member, labelled:
 *
 *  - the role's grants, from `ROLE_PERMISSION_GRANTS`; and
 *  - the additive overrides stored on the member row, which
 *    `userHoldsPermission` now honors, bounded to what the `owner` role itself
 *    holds so an override can never carry `platform:admin`.
 *
 * A member's Descope token may additionally carry permissions granted directly
 * in the identity provider, which `userHoldsPermission` also honors. We cannot
 * read another user's token, so the footnote says so rather than implying this
 * list is exhaustive.
 *
 * It also lists the MCP capability scopes those permissions grant, through the
 * same `BROWSER_MCP_PERMISSION_POLICY` the API uses for a member's browser
 * session, with the descriptions from `members.listCapabilityScopes`. The
 * member is re-read with `members.getMember` so a role changed since the list
 * loaded is reflected.
 */

import { useQuery } from "@tanstack/react-query";
import type { RefObject } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Skeleton } from "@/components/kumo/skeleton";
import { memberQueryOptions } from "@/lib/query-options/admin";
import {
	MemberAccessForm,
	type MemberAccessFormProps,
} from "./member-access-form";

type MemberAccessSubject = MemberAccessFormProps["member"] & {
	email: string;
	name: string | null;
};

interface MemberAccessDialogProps extends Omit<
	MemberAccessFormProps,
	"member"
> {
	member: MemberAccessSubject;
	onCloseComplete?: () => void;
	open?: boolean;
	opener?: RefObject<HTMLElement | null>;
}

export function MemberAccessDialog({
	member,
	...props
}: Omit<MemberAccessDialogProps, "member"> & {
	member: MemberAccessSubject | null;
}) {
	if (!member) return null;
	return (
		<MemberAccessDialogContent
			{...props}
			key={`${props.organizationId}:${member.id}`}
			member={member}
		/>
	);
}

function MemberAccessDialogContent({
	member: listedMember,
	open = true,
	opener,
	onCloseComplete,
	...props
}: MemberAccessDialogProps) {
	const memberQuery = useQuery({
		...memberQueryOptions({
			organizationId: props.organizationId,
			memberId: listedMember.id,
		}),
		refetchOnMount: "always",
	});
	// Reopening the dialog must also refresh previously cached member details.
	const member =
		memberQuery.isSuccess && memberQuery.isFetchedAfterMount
			? memberQuery.data.data
			: null;
	const subject = member ?? listedMember;

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => !next && !props.isSaving && props.onClose()}
			onOpenChangeComplete={(next) => {
				if (!next) onCloseComplete?.();
			}}
		>
			<DialogContent size="xl" finalFocus={opener}>
				<DialogHeader>
					<DialogTitle>Access for {subject.name || subject.email}</DialogTitle>
					<DialogDescription>
						{subject.name?.trim() ? subject.email : "Organization access"}
					</DialogDescription>
				</DialogHeader>

				{memberQuery.isError ? (
					<DialogBody>
						<LoadError
							title="Member permissions could not be loaded."
							error={memberQuery.error}
							onRetry={() => memberQuery.refetch()}
							retrying={memberQuery.isFetching}
						/>
					</DialogBody>
				) : member ? (
					<MemberAccessForm
						{...props}
						key={JSON.stringify([
							member.id,
							member.role,
							[...(member.customPermissions ?? [])].sort(),
						])}
						member={member}
					/>
				) : (
					<DialogBody>
						<Skeleton
							aria-label="Loading member permissions"
							className="h-48"
							role="status"
						/>
					</DialogBody>
				)}
			</DialogContent>
		</Dialog>
	);
}
