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

import type { MemberRole } from "@tedix/api-contract/schemas/organization";
import {
	describeRolePermissions,
	PERMISSION_GROUPS,
	PERMISSION_METADATA,
	type Permission,
	type PermissionGroup,
	ROLE_METADATA,
	TENANT_GRANTABLE_PERMISSIONS,
} from "@tedix/auth/rbac";
import { useQuery } from "@tanstack/react-query";
import { browserMcpScopes } from "@tedix/auth/browser-mcp-scopes";
import { useState, type RefObject } from "react";
import { Alert, LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Skeleton } from "@/components/kumo/skeleton";
import { KumoSelect } from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { MANAGEABLE_ROLES, roleLabel } from "@/components/team-member-cells";
import { errorMessage } from "@/lib/orpc-error";
import {
	capabilityScopesQueryOptions,
	memberQueryOptions,
} from "@/lib/query-options/admin";

const GROUP_LABELS: Record<PermissionGroup, string> = {
	apps: "Apps",
	tedis: "Tedis",
	os: "OS",
	team: "Organization",
	billing: "Billing",
	platform: "Platform",
};

interface MemberAccessSubject {
	id: string;
	email: string;
	name: string | null;
	role: MemberRole;
	customPermissions: readonly Permission[] | null;
}

interface MemberAccessDialogProps {
	member: MemberAccessSubject;
	organizationId: string;
	onClose: () => void;
	onCloseComplete?: () => void;
	open?: boolean;
	opener?: RefObject<HTMLElement | null>;
	/** Whether the viewer may edit overrides (`team:manage`). */
	canManage: boolean;
	onSave: (memberId: string, permissions: Permission[]) => void;
	onRoleChange?: (memberId: string, role: MemberRole) => void;
	isSaving: boolean;
	error: unknown;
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
					<MemberAccessDialogBody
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

function MemberAccessDialogBody({
	member,
	organizationId,
	onClose,
	canManage,
	onSave,
	onRoleChange,
	isSaving,
	error,
}: MemberAccessDialogProps) {
	const role = ROLE_METADATA[member.role];
	const [nextRole, setNextRole] = useState(member.role);
	const roleChanged = nextRole !== member.role;
	const permissions = describeRolePermissions(member.role);
	const roleGrants = new Set<Permission>(
		permissions.map((entry) => entry.permission),
	);
	const savedOverrides = (member.customPermissions ?? []).filter(
		(permission) => !roleGrants.has(permission),
	);
	const [overrides, setOverrides] = useState<Permission[]>(savedOverrides);
	// Only what the role does NOT already grant is worth offering: an override
	// is additive, so granting something the role holds changes nothing.
	const grantable = TENANT_GRANTABLE_PERMISSIONS.filter(
		(permission) => !roleGrants.has(permission),
	);
	const dirty =
		JSON.stringify([...overrides].sort()) !==
		JSON.stringify([...savedOverrides].sort());

	return (
		<>
			<DialogBody className="space-y-4 [&_code]:wrap-anywhere">
				<div className="flex flex-wrap items-baseline gap-2">
					<Badge variant="secondary">{role.label}</Badge>
					<Text as="span" role="label" tone="secondary">
						{permissions.length} from role · {savedOverrides.length} additional
					</Text>
				</div>
				<Text role="body">{role.description}</Text>
				<Text role="label" tone="secondary">
					Permissions granted directly by the identity provider also apply but
					are not listed here.
				</Text>

				{onRoleChange && member.role !== "owner" ? (
					<div className="grid gap-2">
						<KumoSelect<MemberRole>
							label="Role"
							value={nextRole}
							renderValue={roleLabel}
							disabled={isSaving || dirty}
							onValueChange={(value) => {
								if (value) setNextRole(value);
							}}
						>
							{MANAGEABLE_ROLES.map((option) => (
								<KumoSelect.Option key={option} value={option}>
									{roleLabel(option)}
								</KumoSelect.Option>
							))}
						</KumoSelect>
						{roleChanged ? (
							<Text role="body">
								The {roleLabel(nextRole)} role replaces {role.label}.{" "}
								{ROLE_METADATA[nextRole].description} Any additional permissions
								stay in place.
							</Text>
						) : null}
					</div>
				) : null}

				<Collapsible>
					<CollapsibleDefaultTrigger>
						Role permissions
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<Surface className="grid grid-cols-1 gap-3 p-3 sm:grid-cols-2">
							{permissions.length === 0 ? (
								<Text role="body" tone="secondary">
									This role grants no permissions.
								</Text>
							) : (
								PERMISSION_GROUPS.map((group) => {
									const inGroup = permissions.filter(
										(entry) => entry.group === group,
									);
									if (inGroup.length === 0) return null;
									return (
										<section key={group}>
											<Text
												as="h3"
												className="mb-1"
												role="caption"
												tone="secondary"
												weight="medium"
											>
												{GROUP_LABELS[group]}
											</Text>
											<ul className="space-y-1.5">
												{inGroup.map((entry) => (
													<li key={entry.permission}>
														<div className="flex flex-wrap items-baseline gap-2">
															<Text as="span" weight="medium">
																{entry.label}
															</Text>
															<Text as="code" role="label" tone="secondary">
																{entry.permission}
															</Text>
														</div>
														<Text role="label" tone="secondary">
															{entry.description}
														</Text>
													</li>
												))}
											</ul>
										</section>
									);
								})
							)}
						</Surface>
					</CollapsibleDefaultContent>
				</Collapsible>

				<Collapsible>
					<CollapsibleDefaultTrigger>
						Additional permissions
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<Text className="mb-2" role="label" tone="secondary">
							Granted on top of the role. Cannot exceed what Owner holds, so
							platform authority can never be granted here.
						</Text>
						{overrides.length === 0 && !canManage ? (
							<Text role="body" tone="secondary">
								No additional permissions.
							</Text>
						) : (
							<Surface className="grid grid-cols-1 gap-1.5 p-3 sm:grid-cols-2">
								{grantable.map((permission) => {
									const meta = PERMISSION_METADATA[permission];
									const checked = overrides.includes(permission);
									if (!canManage && !checked) return null;
									return (
										<Checkbox
											checked={checked}
											disabled={!canManage || isSaving || roleChanged}
											key={permission}
											label={
												<span className="flex flex-col">
													<Text as="span">
														{meta.label}{" "}
														<Text as="code" role="label" tone="secondary">
															{permission}
														</Text>
													</Text>
													<Text as="span" role="label" tone="secondary">
														{meta.description}
													</Text>
												</span>
											}
											onCheckedChange={(next) =>
												setOverrides((current) =>
													next === true
														? [...current, permission]
														: current.filter((entry) => entry !== permission),
												)
											}
										/>
									);
								})}
							</Surface>
						)}
					</CollapsibleDefaultContent>
				</Collapsible>

				<Collapsible>
					<CollapsibleDefaultTrigger>
						Capability scopes
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<CapabilityScopesSection
							organizationId={organizationId}
							permissions={[...roleGrants, ...overrides]}
						/>
					</CollapsibleDefaultContent>
				</Collapsible>
			</DialogBody>
			{canManage ? (
				<DialogFooter>
					{error != null && (
						<Alert
							className="w-full"
							variant="destructive"
							description={errorMessage(error, "Access could not be saved.")}
						/>
					)}
					<Button onClick={onClose} disabled={isSaving} variant="outline">
						Cancel
					</Button>
					<Button
						disabled={(!dirty && !roleChanged) || isSaving}
						onClick={() =>
							roleChanged
								? onRoleChange?.(member.id, nextRole)
								: onSave(member.id, overrides)
						}
					>
						{isSaving
							? "Saving…"
							: roleChanged
								? "Change role"
								: "Save permissions"}
					</Button>
				</DialogFooter>
			) : null}
		</>
	);
}

/** The MCP capability scopes a member's role and saved overrides grant. */
function CapabilityScopesSection({
	organizationId,
	permissions,
}: {
	organizationId: string;
	permissions: readonly Permission[];
}) {
	const scopesQuery = useQuery(capabilityScopesQueryOptions(organizationId));
	const held = new Set<Permission>(permissions);
	const granted = new Set<string>(
		browserMcpScopes((permission) => held.has(permission)),
	);
	const scopes = (scopesQuery.data?.data ?? []).filter((entry) =>
		granted.has(entry.scope),
	);

	return (
		<section aria-label="Capability scopes">
			<Text className="mb-2" role="label" tone="secondary">
				The MCP scopes these permissions grant in Tedix OS. An app or agent this
				member connects gets only the scopes they approve for it.
			</Text>
			{scopesQuery.isPending ? (
				<Skeleton
					aria-label="Loading capability scopes"
					className="h-16"
					role="status"
				/>
			) : scopesQuery.isError ? (
				<LoadError
					title="Capability scopes could not be loaded."
					error={scopesQuery.error}
					onRetry={() => scopesQuery.refetch()}
					retrying={scopesQuery.isFetching}
				/>
			) : scopes.length === 0 ? (
				<Text role="body" tone="secondary">
					These permissions grant no capability scopes.
				</Text>
			) : (
				<Surface className="p-3">
					<ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						{scopes.map((entry) => (
							<li key={entry.scope}>
								<div className="flex flex-wrap items-baseline gap-2">
									<Text as="span" weight="medium">
										{entry.label}
									</Text>
									<Text as="code" role="label" tone="secondary">
										{entry.scope}
									</Text>
								</div>
								<Text role="label" tone="secondary">
									{entry.description}
								</Text>
							</li>
						))}
					</ul>
				</Surface>
			)}
		</section>
	);
}
