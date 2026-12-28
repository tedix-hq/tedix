import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { getConnectionInstance } from "@tedix/db/queries/connection-instances";
import { getOsWorkspaceResourceCopy } from "@tedix/db/queries/os-workspaces/resources";
import { readPersonalAccountOutcomes } from "@tedix/db/queries/personal-connection-records";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import type { BaseContext } from "../rpc/orpc";
import {
	personalDelegationLapse,
	type PersonalDelegationLapse,
} from "./personal-resource-delegation-authority";

/**
 * Tells for one owner's consents which of them can no longer be used, from
 * saved records only: nothing here asks the sign-in provider or changes a
 * consent. Accounts and resources are read once per checker.
 */
export function createPersonalDelegationLapseCheck(
	context: BaseContext,
	owner: { organizationId: string; ownerUserId: string },
) {
	const reads = new Map<string, Promise<unknown>>();
	function once<T>(key: string, read: () => Promise<T>): Promise<T> {
		const known = reads.get(key) as Promise<T> | undefined;
		if (known) return known;
		const started = read();
		reads.set(key, started);
		return started;
	}
	const account = (id: string, providerId: string) =>
		once(`account:${providerId}:${id}`, () =>
			getConnectionInstance(
				context.db,
				{ userId: owner.ownerUserId },
				id,
				providerId,
			),
		);
	return {
		account,
		async lapse(
			row: PersonalResourceDelegationRow,
		): Promise<PersonalDelegationLapse | null> {
			const session = row.providerId === SESSION_ACTIVITY_RESOURCE.providerId;
			const [resource, connected, outcomes] = await Promise.all([
				once(`resource:${row.workspaceId}:${row.resourceId}`, () =>
					getOsWorkspaceResourceCopy(context.db, {
						organizationId: owner.organizationId,
						workspaceId: row.workspaceId,
						resourceId: row.resourceId,
					}),
				),
				session ? null : account(row.connectionInstanceId, row.providerId),
				session
					? null
					: once("problems", () =>
							readPersonalAccountOutcomes(context.db, owner.ownerUserId),
						),
			]);
			let lapse: PersonalDelegationLapse | null;
			try {
				lapse = await personalDelegationLapse(row, resource, connected);
			} catch {
				// Unreadable scopes are refused on every use, so never show them as working.
				return "account_changed";
			}
			// The last check found the sign-in gone or expired: no run can read it.
			return (
				lapse ??
				(outcomes?.problems.has(row.connectionInstanceId)
					? "disconnected"
					: null)
			);
		},
	};
}
export type PersonalDelegationLapseCheck = ReturnType<
	typeof createPersonalDelegationLapseCheck
>;
