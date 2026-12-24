import type { MemberRole } from "@tedix/api-contract/schemas/organization";
import { describeRolePermissions } from "@tedix/auth/rbac";
import {
	PERMISSION_METADATA,
	type Permission,
	ROLE_METADATA,
	TENANT_GRANTABLE_PERMISSIONS,
} from "@tedix/auth/rbac-definitions";
import { useState } from "react";
import { Alert } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { DialogBody, DialogFooter } from "@/components/kumo/dialog";
import { KumoSelect } from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { MANAGEABLE_ROLES, roleLabel } from "@/components/team-member-cells";
import { errorMessage } from "@/lib/orpc-error";
import { MemberCapabilityScopes } from "./member-capability-scopes";
import { MemberRolePermissions } from "./member-role-permissions";

export interface MemberAccessFormProps {
	member: {
		id: string;
		role: MemberRole;
		customPermissions: readonly Permission[] | null;
	};
	organizationId: string;
	onClose: () => void;
	/** Whether the viewer may edit overrides (`team:manage`). */
	canManage: boolean;
	onSave: (memberId: string, permissions: Permission[]) => void;
	onRoleChange?: (memberId: string, role: MemberRole) => void;
	isSaving: boolean;
	error: unknown;
}

export function MemberAccessForm({
	member,
	organizationId,
	onClose,
	canManage,
	onSave,
	onRoleChange,
	isSaving,
	error,
}: MemberAccessFormProps) {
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

				<MemberRolePermissions permissions={permissions} />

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
						<MemberCapabilityScopes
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
