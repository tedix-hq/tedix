import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { isWorkspaceSkillResource } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { personalAccessOperations } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import {
	createConnectionInstance,
	listConnectionInstances,
	recordConnectionGrant,
} from "@tedix/db/queries/connection-instances";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import {
	createOsWorkspaceResource,
	getOsWorkspaceResource,
} from "../../services/workspace-resource-storage";
import {
	createPersonalResourceDelegation,
	revokePersonalResourceDelegation,
} from "@tedix/db/queries/personal-resource-delegations";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { preparePersonalResourceDelegation } from "../../services/personal-resource-delegation-consent";
import { requireWorkspace } from "./workspace-guards";
import { resolveCreator } from "./workspace-request-context";
import { adoptDefaultPersonalConnection } from "./connections/connection-candidates";
import {
	ownerSkillGrants,
	personalAccessNeed,
	sameSet,
	signedInOwner,
	signedInPerson,
	toolIdsFor,
} from "./schedule-access";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const authorOs = authed.use(AUTHZ.osAuthor);

/** A read grant made from the schedule row lasts this long unless stopped. */
const GRANT_DAYS = 365;

/**
 * "Let this read my Gmail (read-only)": as the signed-in Workspace owner,
 * attach their connected account and grant the skill's worker read access with
 * the declared read-only tools. The consent checks themselves stay in
 * preparePersonalResourceDelegation.
 */
export const allowPersonalRead = authorOs.schedules.allowPersonalRead.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const organizationId = workspace.organizationId;
		const owner = signedInOwner(context, workspace);
		if (!owner)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the Workspace's owner, signed in, can let a skill read their account",
			);
		const db = coreQueryDb(context.env);
		const link = await getOsWorkspaceResource(db, {
			organizationId,
			workspaceId: workspace.id,
			resourceId: input.resourceId,
		});
		const skill =
			link?.status === "active" && isWorkspaceSkillResource(link)
				? await getSkillEntry(
						context.db,
						link.providerResourceId,
						organizationId,
					)
				: undefined;
		if (!link || !skill)
			throw createError(ErrorCodes.NOT_FOUND, "Scheduled skill not found");
		const need = await personalAccessNeed(
			context,
			organizationId,
			skill,
			input.providerId,
		);
		const readTools = need ? toolIdsFor(need, ["read"]) : [];
		if (!need || readTools.length === 0 || !skill.tediId || !skill.revision)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This skill does not declare a read of a personal account",
			);
		const localActivity =
			need.providerId === SESSION_ACTIVITY_RESOURCE.providerId;
		if (localActivity && !context.userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Session activity requires the owner's canonical user identity",
			);
		const localResourceId = crypto.randomUUID();
		const accounts = localActivity
			? []
			: await listConnectionInstances(db, { userId: owner });
		let account = localActivity
			? { id: localResourceId, label: context.userId! }
			: accounts.find(
					(row) =>
						row.providerId === need.providerId &&
						row.tokenIds.length > 0 &&
						row.tokenSub,
				);
		if (!account) {
			let grant;
			try {
				grant = await adoptDefaultPersonalConnection(context, {
					userId: owner,
					providerId: need.providerId,
				});
			} catch (error) {
				if (!(
					error instanceof Error &&
					"code" in error &&
					error.code === "NOT_FOUND"
				))
					throw error;
			}
			if (grant) {
				if (accounts.length >= 100)
					throw createError(ErrorCodes.BAD_REQUEST, "Account limit reached");
				const slot = await createConnectionInstance(db, {
					id: crypto.randomUUID(),
					ownerUserId: owner,
					providerId: need.providerId,
					label: grant.tokenSub,
				});
				const [recorded] = await recordConnectionGrant(db, {
					owner: { userId: owner },
					id: slot.id,
					providerId: need.providerId,
					tokenId: grant.tokenId,
					tokenSub: grant.tokenSub,
				});
				if (!recorded)
					throw createError(
						ErrorCodes.CONFLICT,
						"Account identity changed during adoption",
					);
				account = recorded;
			}
		}
		if (!account)
			return { status: "not_connected" as const, providerId: need.providerId };
		const attached = (
			await listOsWorkspaceResources(db, {
				organizationId,
				workspaceId: workspace.id,
				status: "active",
				limit: 200,
			})
		).find(
			(row) =>
				row.connectionScope === "user" &&
				row.personalOwnerUserId === owner &&
				(localActivity || row.connectionInstanceId === account.id) &&
				row.providerId === need.providerId &&
				row.resourceType === need.resourceType,
		);
		const creator = resolveCreator(context);
		const timestamp = new Date().toISOString();
		const resource =
			attached ??
			(await createOsWorkspaceResource(db, {
				id: localActivity ? localResourceId : crypto.randomUUID(),
				organizationId,
				workspaceId: workspace.id,
				slot: null,
				providerId: need.providerId,
				connectionScope: "user",
				personalOwnerUserId: owner,
				connectionInstanceId: account.id,
				requiredScopes: JSON.stringify(need.requiredScopes),
				providerAccess: null,
				resourceType: need.resourceType,
				providerResourceId: account.label,
				name: localActivity
					? "My session activity"
					: `${need.providerName}: ${account.label}`.slice(0, 200),
				metadata: "{}",
				status: "active",
				createdByKind: creator.kind,
				createdById: creator.id,
				createdAt: timestamp,
				updatedAt: timestamp,
				removedAt: null,
			}));
		const grant = await createPersonalResourceDelegation(
			context.db,
			await preparePersonalResourceDelegation(context, {
				tediId: skill.tediId,
				skillId: skill.id,
				skillRevision: skill.revision,
				workspaceId: workspace.id,
				resourceId: resource.id,
				connectionInstanceId: resource.connectionInstanceId!,
				operations: ["read"],
				toolIds: readTools,
				expiresAt: new Date(Date.now() + GRANT_DAYS * 86_400_000).toISOString(),
			}),
		);
		return { status: "allowed" as const, grantId: grant.id };
	},
);

/**
 * The level chosen on an attached personal account's row: for each skill the
 * Workspace links that declares tools for this account, the owner's grant is
 * replaced by one covering exactly the declared tools of that level. An
 * unchanged grant is kept as it is. Only the account's owner, signed in.
 */
export const setPersonalAccess = authorOs.schedules.setPersonalAccess.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const organizationId = workspace.organizationId;
		const caller = signedInPerson(context);
		const db = coreQueryDb(context.env);
		const resources = await listOsWorkspaceResources(db, {
			organizationId,
			workspaceId: workspace.id,
			status: "active",
			limit: 200,
		});
		const resource = resources.find((row) => row.id === input.resourceId);
		if (!resource || resource.connectionScope !== "user")
			throw createError(ErrorCodes.NOT_FOUND, "Personal account not found");
		if (!caller || resource.personalOwnerUserId !== caller)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the account's owner, signed in, can choose what skills may do with it",
			);
		const connectionInstanceId = resource.connectionInstanceId;
		if (!connectionInstanceId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This account is not bound to a connected account",
			);
		const operations = personalAccessOperations(input.level);
		const skills: {
			skillId: string;
			grantId: string | null;
			toolIds: string[];
		}[] = [];
		for (const link of resources.filter(isWorkspaceSkillResource)) {
			const skill = await getSkillEntry(
				context.db,
				link.providerResourceId,
				organizationId,
			);
			if (!skill?.tediId || !skill.revision) continue;
			const need = await personalAccessNeed(
				context,
				organizationId,
				skill,
				resource.providerId,
			);
			if (
				!need ||
				need.providerId !== resource.providerId ||
				need.resourceType !== resource.resourceType
			)
				continue;
			const toolIds = toolIdsFor(need, operations).sort();
			const granted = [
				...new Set(
					need.tools
						.filter((tool) => toolIds.includes(tool.toolId))
						.map((tool) => tool.operation),
				),
			].sort();
			const current = (
				await ownerSkillGrants(context, {
					organizationId,
					ownerUserId: caller,
					skill,
					workspaceId: workspace.id,
					providerId: resource.providerId,
				})
			).filter((row) => row.resourceId === resource.id);
			const kept = current.find(
				(row) =>
					toolIds.length > 0 &&
					sameSet(row.toolIds, toolIds) &&
					sameSet(row.operations, granted),
			);
			const grant =
				kept ??
				(toolIds.length > 0
					? await createPersonalResourceDelegation(
							context.db,
							await preparePersonalResourceDelegation(context, {
								tediId: skill.tediId,
								skillId: skill.id,
								skillRevision: skill.revision,
								workspaceId: workspace.id,
								resourceId: resource.id,
								connectionInstanceId,
								operations: granted,
								toolIds,
								expiresAt: new Date(
									Date.now() + GRANT_DAYS * 86_400_000,
								).toISOString(),
							}),
						)
					: null);
			const revokedAt = new Date().toISOString();
			for (const row of current)
				if (row.id !== grant?.id)
					await revokePersonalResourceDelegation(context.db, {
						organizationId,
						ownerUserId: caller,
						id: row.id,
						revokedAt,
					});
			skills.push({ skillId: skill.id, grantId: grant?.id ?? null, toolIds });
		}
		return { level: input.level, skills };
	},
);
