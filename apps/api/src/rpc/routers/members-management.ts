import { assertDescopeOk } from "@tedix/auth/descope";
import {
	LOCAL_DEMO_ISSUER,
	LOCAL_DEMO_ORGANIZATION_ID,
	LOCAL_DEMO_TEAMMATES,
	LOCAL_DEMO_TENANT_ID,
	LOCAL_DEMO_USER_ID,
} from "@tedix/auth/local-demo";
import { isTenantGrantablePermission } from "@tedix/auth/rbac";
import { isPlatformPrincipal } from "@tedix/auth/types";
import type {
	HandoverItem,
	MemberRemovalPreviewItem,
} from "@tedix/api-contract/schemas/member-removal";
import {
	RemovalCheckKindSchema,
	RemovalCheckSchema,
	RemovalScheduleSchema,
} from "@tedix/api-contract/schemas/member-removal";
import { getAuditEventsByResource } from "@tedix/db/queries/audit/search";
import {
	commitMemberRemoval,
	getMemberRemovalRecord,
	listMemberRemovalRecords,
	listMemberRemovalRecipients,
	readMemberRemovalInventory,
} from "@tedix/db/queries/member-removal";
import {
	getMemberByCanonicalUserId,
	getMemberByIdForOrganization,
	getMemberByUserId,
} from "@tedix/db/queries/member-reads";
import {
	setMemberPermissions as setMemberPermissionsD1,
	updateMemberRole as updateMemberRoleD1,
} from "@tedix/db/queries/organization-members";
import {
	getOsWorkspacesByIds,
	isOsWorkspaceVisibleTo,
} from "@tedix/db/queries/os-workspaces/workspaces";
import {
	getDescopeManagement,
	isLocalWithoutDescope,
} from "../../lib/descope-management";
import {
	assertCanManageTarget,
	requireAdminOrOwner,
} from "../../lib/member-roles";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { descopeTenantRolesForMemberRole } from "../../services/membership-reconciliation";
import { resolveOsWorkspaceContentViewer } from "../../services/os-workspace-visibility";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import {
	authedMembersOs,
	formatMemberResponse,
	getDescopeTenantId,
} from "./members-common";
import { requireOrganizationAccess } from "./members-guards";
import { canReadDerivedRevision } from "./os-output-access";
import {
	changeRemovalSchedule,
	readRepeatingTasks,
	removalScheduleDetails,
} from "./member-removal-schedules";

export const updateMemberRoleContract = authedMembersOs.updateMemberRole
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, memberId, role } = input;

		await requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);

		// Owner is deliberately a platform-control-plane operation. Tenant admins
		// and org_admin tedis can manage their own team, but cannot mint another
		// owner; a verified platform principal can add an owner without demoting
		// the existing one. D1 supports multiple active owners and the existing
		// last-owner invariant protects later demotions/removals.
		if (role === "owner" && !isPlatformPrincipal(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a platform principal can assign an additional organization owner.",
			);
		}

		const member = await getMemberByIdForOrganization(db, {
			organizationId,
			memberId,
		});
		if (!member) {
			throw createError(ErrorCodes.NOT_FOUND, "Member not found");
		}

		// Cannot act on a member who outranks you (an admin must not modify an owner).
		assertCanManageTarget(context, member.role);

		const descopeTenantId = await getDescopeTenantId(db, organizationId);
		// An invited person who has not signed in has no provider subject yet.
		const needsDescopeSync = Boolean(descopeTenantId && member.descopeUserId);
		const mgmt = needsDescopeSync ? getDescopeManagement(context.env) : null;
		if (needsDescopeSync && !mgmt) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Descope role synchronization is unavailable; member role was not changed",
			);
		}

		// D1 is primary, but a failed provider sync must not look like full success.
		// Retrying the same role reconciles a partial update without changing scope.
		const updated = await updateMemberRoleD1(
			db,
			organizationId,
			memberId,
			role,
		);
		if (!updated) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Cannot demote the last owner. Assign another owner first.",
			);
		}
		if (member.role !== updated.role) {
			const actor = auditActor(context);
			await emitAuditEvent(db, {
				organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "member.role_changed",
				resourceType: "organization_member",
				resourceId: memberId,
				metadata: {
					...actor.actorMetadata,
					email: member.email,
					role: updated.role,
				},
			});
		}
		if (mgmt && descopeTenantId && member.descopeUserId) {
			let synced;
			try {
				synced = await mgmt.management.user.setTenantRoles(
					member.descopeUserId,
					descopeTenantId,
					descopeTenantRolesForMemberRole(role),
				);
			} catch (error) {
				console.error("[Teams] Descope member role sync threw", {
					exception: safeExceptionTopology(error),
				});
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Member role changed in Tedix but Descope synchronization failed; retry the same role",
				);
			}
			if (!synced.ok) {
				console.error("[Teams] Descope member role sync failed:", {
					code: synced.error?.errorCode,
				});
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					"Member role changed in Tedix but Descope synchronization failed; retry the same role",
				);
			}
		}

		return {
			data: formatMemberResponse(updated),
		};
	});

/**
 * Replaces the additive grants layered on a member's role. PUT semantics: the
 * request carries the complete desired list and an empty array clears every
 * override, so a caller never has to read-modify-write to revoke one.
 *
 * The escalation boundary is `TENANT_GRANTABLE_PERMISSIONS` — exactly what the
 * `owner` role itself holds — so a tenant administrator can never mint
 * `platform:admin` or `catalog:manage` through this path. Enforced on write
 * here, and again on read in `userHoldsPermission`, so a row written by any
 * other path stays inert.
 */
export const setMemberPermissionsContract = authedMembersOs.setMemberPermissions
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { organizationId, memberId, permissions } = input;

		await requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);

		const member = await getMemberByIdForOrganization(db, {
			organizationId,
			memberId,
		});
		if (!member) {
			throw createError(ErrorCodes.NOT_FOUND, "Member not found");
		}

		// An admin must not edit an owner's authority.
		assertCanManageTarget(context, member.role);

		const forbidden = permissions.filter(
			(permission) => !isTenantGrantablePermission(permission),
		);
		if (forbidden.length > 0) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Cannot grant permissions beyond the owner role: ${forbidden.join(", ")}`,
			);
		}

		const deduped = [...new Set(permissions)].sort();
		const updated = await setMemberPermissionsD1(db, memberId, deduped);

		const actor = auditActor(context);
		await emitAuditEvent(db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.permissions_set",
			resourceType: "organization_member",
			resourceId: memberId,
			metadata: {
				...actor.actorMetadata,
				email: member.email,
				role: member.role,
				previous: member.customPermissions ?? [],
				granted: deduped,
			},
		});

		return { data: formatMemberResponse(updated) };
	});

async function memberRemovalTarget(
	context: BaseContext,
	{ organizationId, memberId }: { organizationId: string; memberId: string },
) {
	const organization = await requireOrganizationAccess(context, organizationId);
	requireAdminOrOwner(context);
	const member = await getMemberByIdForOrganization(context.db, {
		organizationId,
		memberId,
	});
	if (!member) throw createError(ErrorCodes.NOT_FOUND, "Member not found");
	assertCanManageTarget(context, member.role);
	if (member.status === "left") {
		throw createError(
			ErrorCodes.CONFLICT,
			"This member has already left the organization.",
		);
	}
	if (member.role === "owner") {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Cannot remove organization owner. Transfer ownership first.",
		);
	}
	const userIds = [member.userId, member.descopeUserId].filter(
		(id): id is string => Boolean(id),
	);
	return {
		member,
		scope: { organizationId, memberId, userIds },
		descopeTenantId: organization.descopeTenantId,
	};
}

export const listRemovalsContract = authedMembersOs.listRemovals
	.use(withAuthorization("team:manage", "team:read"))
	.handler(async ({ input, context }) => {
		await requireOrganizationAccess(context, input.organizationId);
		requireAdminOrOwner(context);
		return listMemberRemovalRecords(context.db, input);
	});

export const getRemovalContract = authedMembersOs.getRemoval
	.use(withAuthorization("team:manage", "team:read"))
	.handler(async ({ input, context }) => {
		await requireOrganizationAccess(context, input.organizationId);
		requireAdminOrOwner(context);
		const record = await getMemberRemovalRecord(context.db, input);
		if (!record)
			throw createError(ErrorCodes.NOT_FOUND, "Removal record not found");
		const events = await getAuditEventsByResource(
			context.db,
			input.organizationId,
			"organization_member",
			record.memberId,
			100,
			[
				"member.removed",
				"member.schedule_paused",
				"member.schedule_reauthorized",
			],
		);
		const scheduleChanges = [];
		for (const event of events) {
			if (event.timestamp.getTime() > Date.parse(record.removedAt)) continue;
			if (event.action === "member.removed") {
				if (event.timestamp.getTime() < Date.parse(record.removedAt)) break;
				continue;
			}
			const receipt = RemovalScheduleSchema.safeParse(event.metadata?.schedule);
			if (receipt.success) scheduleChanges.push(receipt.data);
		}
		const checks = await Promise.all(
			RemovalCheckKindSchema.options.map(async (check) => {
				const [event] = await getAuditEventsByResource(
					context.db,
					input.organizationId,
					`member_removal_check:${check}`,
					record.id,
					1,
					["member.removal_check_recorded"],
				);
				return RemovalCheckSchema.safeParse(event?.metadata?.result).data;
			}),
		);
		return {
			...record,
			scheduleChanges,
			checks: checks.flatMap((check) => (check ? [check] : [])),
		};
	});

export const recordRemovalCheckContract = authedMembersOs.recordRemovalCheck
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		await requireOrganizationAccess(context, input.organizationId);
		requireAdminOrOwner(context);
		const record = await getMemberRemovalRecord(context.db, input);
		if (!record)
			throw createError(ErrorCodes.NOT_FOUND, "Removal record not found");

		const actor = auditActor(context);
		const recorder =
			actor.actorType === "user"
				? await getMemberByCanonicalUserId(
						context.db,
						input.organizationId,
						actor.actorId,
					)
				: null;
		const result = {
			...input.result,
			recordedAt: new Date().toISOString(),
			recordedBy:
				recorder?.name?.trim() ||
				recorder?.email ||
				(actor.actorType === "user" ? context.user?.email : undefined) ||
				actor.actorId,
		};
		await emitAuditEvent(context.db, {
			organizationId: input.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "member.removal_check_recorded",
			resourceType: `member_removal_check:${result.check}`,
			resourceId: record.id,
			metadata: { ...actor.actorMetadata, result },
		});
		return result;
	});

async function repeatingTaskFingerprint(
	{
		inherited,
		uncheckedScheduleHosts,
	}: Awaited<ReturnType<typeof readRepeatingTasks>>,
	memberId: string,
) {
	const ids = inherited.map(({ id }) => id).sort();
	const snapshot = uncheckedScheduleHosts.length
		? { memberId, ids, uncheckedScheduleHosts }
		: ids;
	const hash = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify(snapshot)),
	);
	return Array.from(new Uint8Array(hash), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

async function previewHandoverItems(
	context: BaseContext,
	organizationId: string,
	items: Awaited<ReturnType<typeof readMemberRemovalInventory>>["items"],
	repeatingTasks: Awaited<ReturnType<typeof readRepeatingTasks>>,
) {
	const workspaceIds = [
		...new Set(
			items.flatMap((item) =>
				item.title && item.workspace_id ? [item.workspace_id] : [],
			),
		),
	];
	const [workspaces, viewer, excludedProjectId] = await Promise.all([
		getOsWorkspacesByIds(context.db, { organizationId, workspaceIds }),
		resolveOsWorkspaceContentViewer(context),
		excludedAgentReviewProjectId(context, organizationId),
	]);
	const sourceAccess = new Map<string | null, Promise<boolean>>();
	const named = await Promise.all(
		items.map(async (item) => {
			const {
				id,
				kind,
				title,
				workspace_id,
				project_id,
				check_sources,
				access_envelope,
			} = item;
			if (!title || project_id === excludedProjectId) return null;
			if (workspace_id) {
				const workspace = workspaces.get(workspace_id);
				if (!workspace || !isOsWorkspaceVisibleTo(workspace, viewer))
					return null;
			}
			if (check_sources) {
				let readable = sourceAccess.get(access_envelope);
				if (!readable) {
					readable = canReadDerivedRevision(context, {
						organizationId,
						accessEnvelope: access_envelope,
					});
					sourceAccess.set(access_envelope, readable);
				}
				if (!(await readable)) return null;
			}
			return { id, kind, title };
		}),
	);

	function group(needsAccount: boolean, hiddenSchedules: number) {
		const rows: MemberRemovalPreviewItem[] = [];
		const hidden = new Map<HandoverItem["kind"], number>();
		if (hiddenSchedules) hidden.set("repeatingTask", hiddenSchedules);
		for (const [index, item] of items.entries()) {
			if (Boolean(item.needs_account) !== needsAccount) continue;
			const visible = named[index];
			if (visible) rows.push(visible);
			else hidden.set(item.kind, (hidden.get(item.kind) ?? 0) + 1);
		}
		for (const [kind, hiddenCount] of hidden) rows.push({ kind, hiddenCount });
		return rows;
	}

	return {
		transfers: group(false, repeatingTasks.inherited.length),
		needsAccount: group(
			true,
			repeatingTasks.needsAuthorization -
				repeatingTasks.details.filter(
					({ status }) => status === "needs_authorization",
				).length,
		),
	};
}

export const removalPreviewContract = authedMembersOs.removalPreview
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		const { scope } = await memberRemovalTarget(context, input);
		const [
			{
				reviewedInventory,
				needsScheduleAuthorization,
				items,
				personSchedules,
				...counts
			},
			recipients,
			repeatingTasks,
		] = await Promise.all([
			readMemberRemovalInventory(context.db, scope),
			listMemberRemovalRecipients(context.db, scope),
			readRepeatingTasks(context, scope),
		]);
		return {
			items: await previewHandoverItems(
				context,
				scope.organizationId,
				items,
				repeatingTasks,
			),
			counts: {
				...counts,
				repeatingTasks:
					counts.repeatingTasks +
					repeatingTasks.inherited.length +
					repeatingTasks.needsAuthorization,
			},
			reviewedInventory: `${reviewedInventory}:${await repeatingTaskFingerprint(repeatingTasks, input.memberId)}`,
			recipients,
			repeatingTaskDetails: await removalScheduleDetails(
				context,
				scope.organizationId,
				personSchedules,
				repeatingTasks.details,
				scope.userIds,
			),
			blockedByRepeatingTasks:
				needsScheduleAuthorization || repeatingTasks.needsAuthorization > 0,
			uncheckedScheduleHosts: repeatingTasks.uncheckedScheduleHosts,
		};
	});

export const changeRemovalScheduleContract =
	authedMembersOs.changeRemovalSchedule
		.use(withAuthorization("team:manage", "team:write"))
		.handler(async ({ input, context }) => {
			const { scope } = await memberRemovalTarget(context, input);
			return changeRemovalSchedule(context, scope, input.change);
		});

export const removeMemberContract = authedMembersOs.removeMember
	.use(withAuthorization("team:manage", "team:write"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			organizationId,
			memberId,
			newOwnerMemberId,
			reviewedInventory,
			acceptUncheckedScheduleHosts,
		} = input;
		const { member, scope, descopeTenantId } = await memberRemovalTarget(
			context,
			input,
		);
		const repeatingTasks = await readRepeatingTasks(context, scope);
		if (repeatingTasks.needsAuthorization) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Authorize or pause this person's repeating tasks before removal.",
			);
		}
		const [coreInventory, inheritedFingerprint] =
			reviewedInventory?.split(":") ?? [];
		const { uncheckedScheduleHosts } = repeatingTasks;
		if (uncheckedScheduleHosts.length && !acceptUncheckedScheduleHosts) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Some repeating tasks could not be checked. Review and acknowledge the unchecked tedi hosts before removing this member.",
			);
		}
		if (repeatingTasks.inherited.length && !newOwnerMemberId) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Choose a new owner for this person’s repeating tasks before removing them.",
			);
		}
		if (
			(newOwnerMemberId || acceptUncheckedScheduleHosts) &&
			inheritedFingerprint !==
				(await repeatingTaskFingerprint(repeatingTasks, memberId))
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Repeating tasks changed. Review what this person owns again before removing them.",
			);
		}

		const providerSubject = member.descopeUserId;
		// The bundled identities have no provider account to remove. Their
		// sessions are authorized against the local membership on each request.
		const localDemoRemoval =
			organizationId === LOCAL_DEMO_ORGANIZATION_ID &&
			descopeTenantId === LOCAL_DEMO_TENANT_ID &&
			context.user?.iss === LOCAL_DEMO_ISSUER &&
			context.user.sub === LOCAL_DEMO_USER_ID &&
			isLocalWithoutDescope(context.env) &&
			LOCAL_DEMO_TEAMMATES.some(
				(person) =>
					person.id === member.userId && person.subject === providerSubject,
			);
		const mgmt =
			descopeTenantId && providerSubject && !localDemoRemoval
				? getDescopeManagement(context.env, true)
				: null;
		const actor = auditActor(context);
		const remover =
			actor.actorType === "user"
				? ((await getMemberByCanonicalUserId(
						db,
						organizationId,
						actor.actorId,
					)) ?? (await getMemberByUserId(db, organizationId, actor.actorId)))
				: null;
		const removed = await commitMemberRemoval(db, {
			...scope,
			role: member.role,
			status: member.status,
			userId: member.userId,
			removedById: actor.actorId,
			removedBy:
				remover?.name?.trim() ||
				remover?.email ||
				context.user?.email ||
				actor.actorId,
			inheritedSchedules: repeatingTasks.inherited,
			newOwnerMemberId,
			reviewedInventory: coreInventory,
		});
		if (!removed) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Review what this person owns again and choose an eligible new owner before removing them.",
			);
		}

		// As with self-departure, keep the inactive row if the provider cannot be
		// reached. Membership reconciliation can retry without repeating the handoff.
		let providerSyncPending = false;
		if (mgmt && descopeTenantId && providerSubject) {
			try {
				assertDescopeOk(
					await mgmt.management.user.removeTenant(
						providerSubject,
						descopeTenantId,
					),
					"user.removeTenant",
				);
			} catch (error) {
				providerSyncPending = true;
				console.error("[Teams] Departure provider sync failed", {
					exception: safeExceptionTopology(error),
				});
			}
		}

		await emitAuditEvent(db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action:
				member.status === "invited"
					? "member.invitation_cancelled"
					: "member.removed",
			resourceType: "organization_member",
			resourceId: memberId,
			metadata: {
				...actor.actorMetadata,
				email: member.email,
				newOwnerMemberId,
				providerSyncPending,
				...(uncheckedScheduleHosts.length ? { uncheckedScheduleHosts } : {}),
			},
		});

		return {
			success: true,
			message: `Member ${member.email} removed from organization`,
			providerSyncPending,
		};
	});
