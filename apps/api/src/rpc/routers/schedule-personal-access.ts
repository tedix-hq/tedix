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
import {
	getOsWorkspaceResourceCopy,
	listOsWorkspacePersonalResources,
	listOsWorkspaceSkillResources,
} from "@tedix/db/queries/os-workspaces/resources";
import { queryWorkspaceResource } from "../../services/workspace-resource-storage";
import {
	createPersonalResourceDelegation,
	revokePersonalResourceDelegation,
} from "@tedix/db/queries/personal-resource-delegations";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { preparePersonalResourceDelegation } from "../../services/personal-resource-delegation-consent";
import { createPersonalDelegationLapseCheck } from "../../services/personal-resource-delegation-lapse";
import { requireWorkspace } from "./workspace-guards";
import { resolveCreator } from "./workspace-request-context";
import { adoptDefaultPersonalConnection } from "./connections/connection-candidates";
import {
	chooseAttachedAccount,
	grantBlockedBy,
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
 * use the account attached here (or attach their only one) and grant the
 * skill's worker read access with the declared read-only tools. The consent checks themselves stay in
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
		const link = await queryWorkspaceResource(db, "get", {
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
		const earlier = await ownerSkillGrants(context, {
			organizationId,
			ownerUserId: owner,
			skill,
			workspaceId: workspace.id,
		});
		if (input.renewGrantId)
			return renewLapsedGrant(context, {
				organizationId,
				ownerUserId: owner,
				workspaceId: workspace.id,
				skill,
				grants: earlier,
				grantId: input.renewGrantId,
			});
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
		const resources = await listOsWorkspacePersonalResources(db, {
			organizationId,
			workspaceId: workspace.id,
			personalOwnerUserId: owner,
			providerId: need.providerId,
		});
		const chosen = chooseAttachedAccount(resources, {
			ownerUserId: owner,
			need,
			preferredResourceId: [
				...earlier.live,
				...earlier.lapsed.map(({ row }) => row),
			].find((row) => row.providerId === need.providerId)?.resourceId,
		});
		const accounts = localActivity
			? []
			: await listConnectionInstances(db, { userId: owner });
		const connected = accounts.filter(
			(row) =>
				row.providerId === need.providerId &&
				row.tokenIds.length > 0 &&
				row.tokenSub,
		);
		// Never guess whose data to share: the attached account, else the only one.
		if (
			!localActivity &&
			(chosen === "several" || (!chosen && connected.length > 1))
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				chosen
					? `More than one ${need.providerName} account is attached to this workspace. Remove the ones it should not use, then try again`
					: `You have more than one ${need.providerName} account. Attach the one this workspace should use, then try again`,
			);
		const inUse = chosen === "several" ? null : chosen;
		let account = localActivity
			? { id: localResourceId, label: context.userId! }
			: inUse
				? connected.find((row) => row.id === inUse.connectionInstanceId)
				: connected[0];
		if (!account && !inUse) {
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
		const attached =
			inUse?.resourceType === need.resourceType ? inUse : undefined;
		const creator = resolveCreator(context);
		const timestamp = new Date().toISOString();
		const resource =
			attached ??
			(await queryWorkspaceResource(db, "create", {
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
		await revokeReplaced(
			context,
			earlier.lapsed
				.map(({ row }) => row)
				.filter((row) => row.providerId === need.providerId),
		);
		return {
			status: "allowed" as const,
			grantId: grant.id,
			blockedBy: await grantBlockedBy(context, grant, skill),
		};
	},
);

/** End grants the owner just replaced; the caller has checked they are theirs. */
async function revokeReplaced(
	context: BaseContext,
	rows: PersonalResourceDelegationRow[],
) {
	const revokedAt = new Date().toISOString();
	for (const row of rows)
		await revokePersonalResourceDelegation(context.db, {
			organizationId: row.organizationId,
			ownerUserId: row.ownerUserId,
			id: row.id,
			revokedAt,
		});
}

/**
 * The owner's click that gives a lapsed grant again: the same skill, level and
 * attached account, bound to the account's sign-in as it is now. A grant for
 * any other account is refused, never moved over.
 */
async function renewLapsedGrant(
	context: BaseContext,
	input: {
		organizationId: string;
		ownerUserId: string;
		workspaceId: string;
		skill: NonNullable<Awaited<ReturnType<typeof getSkillEntry>>>;
		grants: Awaited<ReturnType<typeof ownerSkillGrants>>;
		grantId: string;
	},
) {
	const { grants, skill } = input;
	const live = grants.live.find((row) => row.id === input.grantId);
	if (live)
		return {
			status: "allowed" as const,
			grantId: live.id,
			blockedBy: await grantBlockedBy(context, live, skill),
		};
	const lapse = grants.lapsed.find(({ row }) => row.id === input.grantId);
	if (!lapse)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"This permission was already renewed or stopped. Reload the page",
		);
	const { row, reason } = lapse;
	if (reason === "disconnected")
		return { status: "not_connected" as const, providerId: row.providerId };
	if (reason === "account_changed")
		throw createError(
			ErrorCodes.CONFLICT,
			"This permission was given for a different account, so it cannot be renewed. Allow access to the account attached now instead",
		);
	const need = await personalAccessNeed(
		context,
		input.organizationId,
		skill,
		row.providerId,
	);
	const tools = need?.tools.filter((tool) =>
		row.operations.includes(tool.operation),
	);
	if (!tools?.length || !skill.tediId || !skill.revision)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This skill no longer uses that account, so there is nothing to renew",
		);
	const grant = await createPersonalResourceDelegation(
		context.db,
		await preparePersonalResourceDelegation(context, {
			tediId: skill.tediId,
			skillId: skill.id,
			skillRevision: skill.revision,
			workspaceId: input.workspaceId,
			resourceId: row.resourceId,
			connectionInstanceId: row.connectionInstanceId,
			operations: [...new Set(tools.map((tool) => tool.operation))].sort(),
			toolIds: tools.map((tool) => tool.toolId).sort(),
			expiresAt: new Date(Date.now() + GRANT_DAYS * 86_400_000).toISOString(),
		}),
	);
	await revokeReplaced(
		context,
		grants.lapsed
			.map((other) => other.row)
			.filter((other) => other.providerId === row.providerId),
	);
	return {
		status: "allowed" as const,
		grantId: grant.id,
		blockedBy: await grantBlockedBy(context, grant, skill),
	};
}

/**
 * The level chosen on an attached personal account's row: for each skill the
 * Workspace links that declares tools for this account, the owner's grant is
 * replaced by one covering exactly the declared tools of that level. An
 * unchanged grant that still works is kept as it is. Only the account's owner, signed in.
 */
export const setPersonalAccess = authorOs.schedules.setPersonalAccess.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const organizationId = workspace.organizationId;
		const caller = signedInPerson(context);
		const db = coreQueryDb(context.env);
		const resource = await getOsWorkspaceResourceCopy(db, {
			organizationId,
			workspaceId: workspace.id,
			resourceId: input.resourceId,
		});
		if (resource?.status !== "active" || resource.connectionScope !== "user")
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
		const check = createPersonalDelegationLapseCheck(context, {
			organizationId,
			ownerUserId: caller,
		});
		const skills: {
			skillId: string;
			grantId: string | null;
			toolIds: string[];
		}[] = [];
		const links = await listOsWorkspaceSkillResources(db, {
			organizationId,
			workspaceId: workspace.id,
		});
		for (const link of links) {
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
			const grants = await ownerSkillGrants(context, {
				organizationId,
				ownerUserId: caller,
				skill,
				workspaceId: workspace.id,
				providerId: resource.providerId,
				check,
			});
			const here = (row: PersonalResourceDelegationRow) =>
				row.resourceId === resource.id;
			const live = grants.live.filter(here);
			// A lapsed grant is never kept: choosing its level again replaces it.
			const kept = live.find(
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
			await revokeReplaced(
				context,
				[...live, ...grants.lapsed.map(({ row }) => row).filter(here)].filter(
					(row) => row.id !== grant?.id,
				),
			);
			skills.push({ skillId: skill.id, grantId: grant?.id ?? null, toolIds });
		}
		return { level: input.level, skills };
	},
);
