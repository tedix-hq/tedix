import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import type { CreatePersonalResourceDelegation } from "@tedix/api-contract/schemas/personal-resource-delegations";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { getOsWorkspaceResource } from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { NewPersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import type { BaseContext } from "../rpc/orpc";
import { fetchNamedConnection } from "../rpc/routers/connections/connection-candidates";
import {
	declaredToolIds,
	deny,
	personalConnectionGrantFingerprint,
	requirePersonalDelegationOwner,
	scopesFromResource,
	validatePersonalDelegationToken,
} from "./personal-resource-delegation-authority";

export async function preparePersonalResourceDelegation(
	context: BaseContext,
	input: CreatePersonalResourceDelegation,
	now = new Date(),
): Promise<NewPersonalResourceDelegationRow> {
	const owner = await requirePersonalDelegationOwner(context);
	const expires = Date.parse(input.expiresAt);
	if (!Number.isFinite(expires) || expires <= now.getTime())
		deny("Personal consent must have a future expiry");
	const [workspace, resource, tedi, skill] = await Promise.all([
		getOsWorkspace(context.db, {
			organizationId: owner.organizationId,
			workspaceId: input.workspaceId,
		}),
		getOsWorkspaceResource(context.db, {
			organizationId: owner.organizationId,
			workspaceId: input.workspaceId,
			resourceId: input.resourceId,
		}),
		getTediByIdForOrganization(context.db, input.tediId, owner.organizationId),
		getSkillEntry(context.db, input.skillId, owner.organizationId),
	]);
	if (
		workspace?.status !== "active" ||
		resource?.status !== "active" ||
		resource.connectionScope !== "user" ||
		!resource.providerResourceId.trim()
	)
		deny("Select an active personal Workspace resource");
	if (
		!tedi ||
		tedi.retiredAt ||
		!skill ||
		skill.revision !== input.skillRevision ||
		skill.lifecycleState === "archived" ||
		(skill.tediId && skill.tediId !== input.tediId)
	)
		deny("Select an active worker and exact skill revision");
	const declared = declaredToolIds(skill.files?.["SKILL.md"] ?? skill.content);
	if (input.toolIds.some((toolId) => !declared.has(toolId)))
		deny("Consent cannot grant an undeclared skill tool");
	if (resource.providerId === SESSION_ACTIVITY_RESOURCE.providerId) {
		if (
			(workspace.visibility === "private"
				? workspace.ownerUserId
				: workspace.createdByKind === "user"
					? workspace.createdById
					: null) !== owner.ownerUserId ||
			!context.userId ||
			resource.resourceType !== SESSION_ACTIVITY_RESOURCE.resourceType ||
			resource.personalOwnerUserId !== owner.ownerUserId ||
			resource.providerResourceId !== context.userId ||
			resource.connectionInstanceId !== resource.id ||
			input.connectionInstanceId !== resource.id ||
			input.operations.length !== 1 ||
			input.operations[0] !== "read" ||
			input.toolIds.length !== 1 ||
			input.toolIds[0] !== SESSION_ACTIVITY_RESOURCE.toolId ||
			scopesFromResource(resource.requiredScopes).length
		)
			deny(
				"Session activity consent must be the owner's private read-only resource",
			);
		return {
			...input,
			...owner,
			id: crypto.randomUUID(),
			providerId: resource.providerId,
			resourceType: resource.resourceType,
			providerResourceId: context.userId,
			accountSubject: context.userId,
			grantFingerprint: resource.id,
			requiredScopes: [],
			createdAt: now.toISOString(),
			expiresAt: new Date(expires).toISOString(),
			revokedAt: null,
		};
	}
	const account = await getConnectionInstance(
		context.db,
		{ userId: owner.ownerUserId },
		input.connectionInstanceId,
		resource.providerId,
	);
	if (
		resource.personalOwnerUserId !== owner.ownerUserId ||
		resource.connectionInstanceId !== input.connectionInstanceId
	)
		deny("The resource is bound to another personal account");
	if (!account?.tokenSub)
		deny("The exact personal account has no verified identity");
	const grantFingerprint = await personalConnectionGrantFingerprint(
		account.tokenIds,
	);
	const requiredScopes = scopesFromResource(resource.requiredScopes);
	// The live grant check intentionally precedes fetchNamedConnection, which can
	// discover vault grants. It must not revive a disconnected delegation.
	const token = await fetchNamedConnection(
		context,
		{ userId: owner.ownerUserId },
		resource.providerId,
		account.id,
		requiredScopes,
	);
	if (!token)
		deny(
			"This account's sign-in does not give the access this workspace needs. Reconnect it in Connections, allow everything it asks for, then try again",
		);
	validatePersonalDelegationToken(
		{ accountSubject: account.tokenSub, requiredScopes },
		token,
		account.tokenIds,
		token.id,
	);
	const current = await getConnectionInstance(
		context.db,
		{ userId: owner.ownerUserId },
		account.id,
		resource.providerId,
	);
	if (
		!current ||
		current.tokenSub !== account.tokenSub ||
		(await personalConnectionGrantFingerprint(current.tokenIds)) !==
			grantFingerprint
	)
		deny("Connection changed during consent; try again");
	return {
		...input,
		...owner,
		id: crypto.randomUUID(),
		providerId: resource.providerId,
		resourceType: resource.resourceType,
		providerResourceId: resource.providerResourceId,
		accountSubject: account.tokenSub,
		grantFingerprint,
		requiredScopes,
		expiresAt: new Date(expires).toISOString(),
		createdAt: now.toISOString(),
		revokedAt: null,
	};
}
