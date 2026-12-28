import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { personalResourceScopesCover } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getOsWorkspaceResourceCopy } from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { requireOrgId } from "../rpc/org-scope";

export function deny(message: string): never {
	throw createError(ErrorCodes.FORBIDDEN, message);
}
export async function requirePersonalDelegationOwner(
	context: BaseContext,
): Promise<{ organizationId: string; ownerUserId: string }> {
	if (context.authType !== "user" || !context.user?.sub || context.tediId)
		deny("Personal consent requires the authenticated account owner");
	const organizationId = requireOrgId(context);
	const ownerUserId = context.user.sub;
	const membership = await getMemberByUserId(
		context.db,
		organizationId,
		ownerUserId,
	);
	if (membership?.status !== "active")
		deny("An active organization membership is required");
	return { organizationId, ownerUserId };
}
/** Hash identifiers of grants, never OAuth secret material. Reconnection requires new consent. */
export async function personalConnectionGrantFingerprint(
	tokenIds: string[],
): Promise<string> {
	if (
		!Array.isArray(tokenIds) ||
		tokenIds.length === 0 ||
		tokenIds.some((id) => typeof id !== "string" || !id.trim())
	)
		deny("The exact personal account is disconnected");
	const bytes = new TextEncoder().encode(
		JSON.stringify([...new Set(tokenIds)].sort()),
	);
	return Array.from(
		new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");
}
export function scopesFromResource(value: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		deny("Resource scopes are invalid");
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length > 50 ||
		!parsed.every(
			(s) =>
				typeof s === "string" &&
				s.trim() === s &&
				s.length > 0 &&
				s.length <= 300,
		)
	)
		deny("Resource scopes are invalid");
	return [...new Set(parsed as string[])].sort();
}
export function declaredToolIds(source: string): Set<string> {
	return new Set(Object.values(parseCapabilityManifest(source).mcp).flat());
}
/** Validate returned vault metadata too; a token for another grant must never be used. */
export function validatePersonalDelegationToken(
	row: Pick<PersonalResourceDelegationRow, "accountSubject" | "requiredScopes">,
	token: { tokenSub?: string; scopes?: string[] },
	approvedTokenIds: string[],
	tokenId: string | undefined,
): void {
	if (
		!tokenId ||
		!approvedTokenIds.includes(tokenId) ||
		token.tokenSub !== row.accountSubject ||
		!personalResourceScopesCover(token.scopes ?? [], row.requiredScopes)
	)
		deny("The returned credential is outside the approved account or scopes");
}

/** Why a consent no longer matches the account it was given for. */
export type PersonalDelegationLapse =
	| "reconnected"
	| "disconnected"
	| "account_changed";

/**
 * Compare a consent with its attached resource and account as they are now;
 * null while they still match. Every use enforces this same answer, so what a
 * page shows cannot differ from what a run may do.
 */
export async function personalDelegationLapse(
	row: PersonalResourceDelegationRow,
	resource: Awaited<ReturnType<typeof getOsWorkspaceResourceCopy>>,
	account: Awaited<ReturnType<typeof getConnectionInstance>> | null,
): Promise<PersonalDelegationLapse | null> {
	if (
		!resource ||
		resource.status !== "active" ||
		resource.connectionScope !== "user" ||
		resource.personalOwnerUserId !== row.ownerUserId ||
		resource.connectionInstanceId !== row.connectionInstanceId ||
		resource.providerId !== row.providerId ||
		resource.resourceType !== row.resourceType ||
		resource.providerResourceId !== row.providerResourceId
	)
		return "account_changed";
	if (row.providerId === SESSION_ACTIVITY_RESOURCE.providerId) return null;
	if (!account || account.tokenSub !== row.accountSubject)
		return "account_changed";
	if (!account.tokenIds.length) return "disconnected";
	return sameScopes(resource.requiredScopes, row.requiredScopes) &&
		(await personalConnectionGrantFingerprint(account.tokenIds)) ===
			row.grantFingerprint
		? null
		: "reconnected";
}

function sameScopes(declared: string, consented: readonly string[]): boolean {
	const current = scopesFromResource(declared);
	return (
		current.length === consented.length &&
		current.every((scope) => consented.includes(scope))
	);
}

export async function validateLivePersonalDelegation(
	context: BaseContext,
	row: PersonalResourceDelegationRow,
	now = new Date(),
): Promise<string[]> {
	const organizationId = requireOrgId(context);
	if (
		row.organizationId !== organizationId ||
		row.revokedAt ||
		!Number.isFinite(Date.parse(row.expiresAt)) ||
		Date.parse(row.expiresAt) <= now.getTime()
	)
		deny("Personal consent is revoked or expired");
	const [membership, tedi, workspace, resource, account, skill] =
		await Promise.all([
			getMemberByUserId(context.db, organizationId, row.ownerUserId),
			getTediByIdForOrganization(context.db, row.tediId, organizationId),
			getOsWorkspace(context.db, {
				organizationId,
				workspaceId: row.workspaceId,
			}),
			getOsWorkspaceResourceCopy(context.db, {
				organizationId,
				workspaceId: row.workspaceId,
				resourceId: row.resourceId,
			}),
			row.providerId === SESSION_ACTIVITY_RESOURCE.providerId
				? Promise.resolve(null)
				: getConnectionInstance(
						context.db,
						{ userId: row.ownerUserId },
						row.connectionInstanceId,
						row.providerId,
					),
			getSkillEntry(context.db, row.skillId, organizationId),
		]);
	const lapse = await personalDelegationLapse(row, resource, account);
	if (
		membership?.status !== "active" ||
		!skill ||
		skill.lifecycleState === "archived" ||
		(skill.tediId && skill.tediId !== row.tediId) ||
		!tedi ||
		tedi.retiredAt ||
		workspace?.status !== "active" ||
		!resource ||
		lapse === "account_changed"
	)
		deny("Personal consent dependencies are no longer active or have changed");
	if (row.providerId === SESSION_ACTIVITY_RESOURCE.providerId) {
		if (
			(workspace.visibility === "private"
				? workspace.ownerUserId
				: workspace.createdByKind === "user"
					? workspace.createdById
					: null) !== row.ownerUserId ||
			membership.userId !== row.accountSubject ||
			row.providerResourceId !== row.accountSubject ||
			row.resourceType !== SESSION_ACTIVITY_RESOURCE.resourceType ||
			row.connectionInstanceId !== row.resourceId ||
			row.grantFingerprint !== row.resourceId ||
			row.operations.length !== 1 ||
			row.operations[0] !== "read" ||
			row.toolIds.length !== 1 ||
			row.toolIds[0] !== SESSION_ACTIVITY_RESOURCE.toolId ||
			row.requiredScopes.length ||
			scopesFromResource(resource.requiredScopes).length
		)
			deny("Session activity consent dependencies changed");
		return [];
	}
	if (!account || lapse === "disconnected")
		deny("The exact personal account is disconnected");
	if (lapse)
		deny("The resource scopes or connection grants changed; renew consent");
	return account.tokenIds;
}
