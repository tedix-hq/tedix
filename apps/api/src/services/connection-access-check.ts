import { canonicalDigest } from "../lib/blueprint-digest";
import type { ConnectionAccessCheck } from "@tedix/api-contract/schemas/connection-inventory";
import { resourceCapabilityProfile } from "@tedix/api-contract/utils/provider-capability-profiles";
import type { OrganizationMetadata } from "@tedix/db/schema/organizations";
import { listConnectionInstances } from "@tedix/db/queries/connection-instances";
import { getConnectionProviderByDescopeAppId } from "@tedix/db/queries/connection-providers";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import { guardedFetch } from "@tedix/ssrf-guard";
import { type BaseContext, ErrorCodes, createError } from "../rpc/orpc";

/** Provider categories whose resources carry per-person sharing. */
const DOCUMENT_STORE_CATEGORIES = new Set(["productivity", "storage"]);

/**
 * "Check each person's access" for one organization account: the org admin
 * override when one exists, otherwise on for document stores (a document
 * category, or a provider with a per-person access probe) and off for
 * service accounts.
 */
export function resolveConnectionAccessCheck(
	metadata: OrganizationMetadata | null | undefined,
	connectionInstanceId: string,
	provider: { appId: string; category?: string },
): ConnectionAccessCheck {
	const override = metadata?.connectionAccessChecks?.find(
		(entry) => entry.connectionInstanceId === connectionInstanceId,
	);
	if (override)
		return {
			checkEachPersonsAccess: override.checkEachPersonsAccess,
			source: "admin",
		};
	return {
		checkEachPersonsAccess:
			DOCUMENT_STORE_CATEGORIES.has(provider.category ?? "") ||
			Object.hasOwn(ACCESS_PROBES, provider.appId),
		source: "default",
	};
}

export type OwnAccessOutcome =
	/** The read ran on the reader's own account. */
	| "own_account"
	/** The organization account has the check off. */
	| "not_checked"
	/** The reader's own account opened the resource. */
	| "verified"
	/** The reader has an account, but this provider has no access probe. */
	| "unverified"
	| "no_linked_account"
	| "no_access"
	| "check_failed";

const DENYING_OUTCOMES = new Set<OwnAccessOutcome>([
	"no_linked_account",
	"no_access",
	"check_failed",
]);

export function ownAccessDenies(outcome: OwnAccessOutcome): boolean {
	return DENYING_OUTCOMES.has(outcome);
}

/** The resource a read targets: a workspace slot or a live tool call's verified page. */
export type OwnAccessTarget = Pick<
	OsWorkspaceResourceRow,
	| "organizationId"
	| "providerId"
	| "providerResourceId"
	| "connectionInstanceId"
	| "connectionScope"
>;

/** One provider read with the reader's own token; true when the resource opened. */
type AccessProbe = (
	token: string,
	resource: OwnAccessTarget,
	fetchFn?: typeof fetch,
) => Promise<boolean>;

/** Notion: pages and databases are both blocks; 403/404 means not shared with this person. */
const notionProbe: AccessProbe = async (token, resource, fetchFn) => {
	const resourceId = resourceCapabilityProfile("notion_page")?.normalize(
		resource.providerResourceId,
	);
	if (!resourceId) throw new Error("Unrecognised Notion resource id");
	const response = await guardedFetch(
		`https://api.notion.com/v1/blocks/${resourceId}`,
		{
			headers: {
				Authorization: `Bearer ${token}`,
				"Notion-Version": "2022-06-28",
			},
			signal: AbortSignal.timeout(5_000),
		},
		fetchFn ? { fetchFn } : undefined,
	);
	if (response.ok) return true;
	if (response.status === 403 || response.status === 404) return false;
	throw new Error(`Notion access probe returned ${response.status}`);
};

const googleTaskListProbe: AccessProbe = async (token, resource, fetchFn) => {
	const list = resourceCapabilityProfile("google_task_list")?.normalize(
		resource.providerResourceId,
	);
	if (!list) throw new Error("Unrecognised Google Tasks list id");
	const response = await guardedFetch(
		"https://tasks.googleapis.com/tasks/v1/users/@me/lists/" +
			list +
			"?fields=id",
		{
			headers: { Authorization: "Bearer " + token },
			signal: AbortSignal.timeout(5000),
		},
		fetchFn ? { fetchFn } : undefined,
	);
	if (response.ok) return (await response.json<{ id?: string }>()).id === list;
	if (response.status === 403 || response.status === 404) return false;
	throw new Error("Google Tasks access probe returned " + response.status);
};

const ACCESS_PROBES: Record<string, AccessProbe> = {
	notion: notionProbe,
	"google-tasks": googleTaskListProbe,
};

/**
 * Whether the reader could open the slot's resource with their own linked
 * account. Never throws: a failed probe is reported, and callers fail closed.
 */
export async function checkOwnProviderAccess(
	context: BaseContext,
	actingUserId: string | null,
	resource: OwnAccessTarget,
	options: { fetchFn?: typeof fetch } = {},
): Promise<OwnAccessOutcome> {
	// A run with no person behind it has no own account to check.
	if (!actingUserId) return "no_linked_account";
	const own = (
		await listConnectionInstances(context.db, { userId: actingUserId })
	).find(
		(row) =>
			row.providerId === resource.providerId &&
			row.tokenIds.length > 0 &&
			row.tokenSub,
	);
	if (!own) return "no_linked_account";
	const probe = ACCESS_PROBES[resource.providerId];
	if (!probe) return "unverified";
	try {
		const { fetchNamedConnection } =
			await import("../rpc/routers/connections/connection-candidates");
		const token = await fetchNamedConnection(
			context,
			{ userId: actingUserId },
			resource.providerId,
			own.id,
		);
		if (!token?.accessToken) return "check_failed";
		if (!(await probe(token.accessToken, resource, options.fetchFn)))
			return "no_access";
		// Consent can change while the provider answers. A successful probe
		// only applies to the grant that started it.
		const current = (
			await listConnectionInstances(context.db, { userId: actingUserId })
		).find((row) => row.id === own.id);
		return current &&
			(await canonicalDigest(current)) === (await canonicalDigest(own))
			? "verified"
			: "check_failed";
	} catch {
		return "check_failed";
	}
}

export interface OwnAccessEvaluation {
	/** null on a personal slot: the read already runs on the reader's own account. */
	setting: ConnectionAccessCheck | null;
	outcome: OwnAccessOutcome;
	/** Receipts from the November 2026 audit week carry "audit"; every read now enforces. */
	mode: "enforce";
	wouldDeny: boolean;
	denied: boolean;
	/** True when the read may return data the reader could not open themselves. */
	containsRestrictedData: boolean;
}

/** Evaluates "check each person's access" for one read through an organization account. */
export async function evaluateOwnAccess(
	context: BaseContext,
	actingUserId: string | null,
	resource: OwnAccessTarget,
	options: { fetchFn?: typeof fetch } = {},
): Promise<OwnAccessEvaluation> {
	const mode = "enforce";
	if (resource.connectionScope === "user")
		return {
			setting: null,
			outcome: "own_account",
			mode,
			wouldDeny: false,
			denied: false,
			containsRestrictedData: false,
		};
	const [organization, provider] = await Promise.all([
		getOrganizationById(context.db, resource.organizationId),
		getConnectionProviderByDescopeAppId(context.db, resource.providerId),
	]);
	const setting = resolveConnectionAccessCheck(
		organization?.metadata,
		resource.connectionInstanceId ?? "",
		{ appId: resource.providerId, category: provider?.category },
	);
	const outcome = setting.checkEachPersonsAccess
		? await checkOwnProviderAccess(context, actingUserId, resource, options)
		: "not_checked";
	const wouldDeny = ownAccessDenies(outcome);
	return {
		setting,
		outcome,
		mode,
		wouldDeny,
		denied: wouldDeny,
		containsRestrictedData: outcome !== "verified",
	};
}

/** What the reader is told when an enforced check refuses the read. */
export function ownAccessRefusal(
	providerId: string,
	outcome: OwnAccessOutcome,
): string {
	if (outcome === "no_linked_account")
		return `This organization checks each person's ${providerId} access. Link your own ${providerId} account to read this.`;
	if (outcome === "no_access")
		return `Your own ${providerId} account cannot open this resource, so it is not shown through the organization account.`;
	return `Your own ${providerId} access could not be confirmed, so the read was refused. Try again, or reconnect your ${providerId} account.`;
}

/**
 * "Check each person's access" for a live tool call through a pinned
 * organization account, before its token is released. A denial is logged
 * and the call is refused.
 */
export async function assertOwnAccessForToolCall(
	context: BaseContext,
	readerUserId: string | null,
	target: Omit<OwnAccessTarget, "connectionScope">,
): Promise<void> {
	const evaluation = await evaluateOwnAccess(context, readerUserId, {
		...target,
		connectionScope: "tenant",
	});
	if (!evaluation.denied) return;
	console.warn(
		`[Connections] Own-access denied: provider=${target.providerId} slot=${target.connectionInstanceId} outcome=${evaluation.outcome}`,
	);
	throw createError(
		ErrorCodes.FORBIDDEN,
		ownAccessRefusal(target.providerId, evaluation.outcome),
	);
}
