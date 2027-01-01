import {
	getConnectionInstance,
	listConnectionInstances,
} from "@tedix/db/queries/connection-instances";
import type { OsWorkspaceResourceRow } from "@tedix/db/schema/os-workspaces";
import type { BaseContext } from "../rpc/orpc";
import { fetchTenantConnectionToken } from "@tedix/auth/connections";
import { getConnectionProviderByDescopeAppId } from "@tedix/db/queries/connection-providers";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getDescopeManagement } from "../lib/descope-management";
import { defaultTenantCredentialReference } from "./default-connection-reference";
import {
	refuseConnectionCall,
	WorkspaceConnectionNotConnected,
} from "./os-app-connection-guards";

type ConnectionInstanceRow = NonNullable<
	Awaited<ReturnType<typeof getConnectionInstance>>
>;

export async function resolveWorkspaceDefaultAccount(
	context: BaseContext,
	resource: OsWorkspaceResourceRow,
) {
	const { providerId, organizationId } = resource;
	const [org, provider] = await Promise.all([
		getOrganizationById(context.db, organizationId),
		getConnectionProviderByDescopeAppId(context.db, providerId),
	]);
	const tenantId = org?.descopeTenantId;
	if (tenantId && provider) {
		const token = await fetchTenantConnectionToken(
			getDescopeManagement(context.env, true),
			providerId,
			tenantId,
		);
		const account =
			token &&
			(await defaultTenantCredentialReference({
				masterKey: context.env.SECRETS_MASTER_KEY,
				organizationId,
				tenantId,
				providerId,
				providerType: provider.type,
				token,
			}));
		if (account) return { id: undefined, ...account };
	}
	throw new WorkspaceConnectionNotConnected(
		"The default organization account is unavailable.",
	);
}
/**
 * The account a call runs on belongs to the person the session acts as.
 * A personal slot resolves from that person's own connected accounts for the
 * provider, never from the workspace owner's; an organization slot resolves
 * from the organization account the slot is bound to, as policy allows.
 */
export async function resolveActingAccount(
	db: BaseContext["db"],
	actingUserId: string | null,
	resource: OsWorkspaceResourceRow,
): Promise<ConnectionInstanceRow> {
	if (resource.connectionScope !== "user") {
		const account = await getConnectionInstance(
			db,
			{ organizationId: resource.organizationId },
			resource.connectionInstanceId!,
			resource.providerId,
		);
		if (!account?.tokenIds.length || !account.tokenSub)
			throw new WorkspaceConnectionNotConnected(
				"Connection call is not permitted for this slot",
			);
		return account;
	}
	if (!actingUserId) refuseConnectionCall();
	if (resource.personalOwnerUserId === actingUserId) {
		const account = await getConnectionInstance(
			db,
			{ userId: actingUserId },
			resource.connectionInstanceId!,
			resource.providerId,
		);
		if (!account?.tokenIds.length || !account.tokenSub)
			throw new WorkspaceConnectionNotConnected(
				"Connection call is not permitted for this slot",
			);
		return account;
	}
	const own = (
		await listConnectionInstances(db, { userId: actingUserId })
	).find(
		(row) =>
			row.providerId === resource.providerId &&
			row.tokenIds.length > 0 &&
			row.tokenSub,
	);
	if (!own)
		throw new WorkspaceConnectionNotConnected(
			`This slot reads a personal ${resource.providerId} account. Connect your own ${resource.providerId} account to use it; the workspace owner's account is never used on your behalf.`,
		);
	return own;
}
