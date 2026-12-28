import type { LeftOutPermission } from "@tedix/api-contract/schemas/connection-authorization";
import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import {
	missingCapabilities,
	projectConnectionCapabilities,
} from "@tedix/api-contract/utils/connection-capabilities";
import { missingConnectionScopes } from "@tedix/api-contract/utils/connection-scopes";
import { recordAccountMarks } from "@tedix/db/queries/connection-account-marks";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { mapConnectionRecord } from "./url-and-scopes";

/** What a working sign-in was not allowed to do, by the rule Connections shows. */
export function leftOutPermissions(
	provider: ConnectionProvider,
	scope: "tenant" | "user",
	granted: string[],
): LeftOutPermission[] {
	return missingCapabilities(
		projectConnectionCapabilities({
			provider,
			scope,
			accountState: "present",
			connection: mapConnectionRecord({
				appId: provider.appId,
				providerName: provider.name,
				status: "connected",
				connectedAt: null,
				tokenExpiresAt: null,
				scopes: granted,
				tokenScope: scope,
			}),
		}),
	).map(({ label, description, requiredScopes }) => ({
		label,
		...(description && { description }),
		scopes: missingConnectionScopes(requiredScopes, granted),
	}));
}

/** Save which checked accounts lack a permission, so lists can say so without a check. */
export async function saveLeftOutPermissions(
	context: Pick<BaseContext, "db">,
	owner: { userId: string } | { organizationId: string },
	checked: ReadonlyMap<string, boolean>,
) {
	try {
		await recordAccountMarks(
			context.db,
			"limited",
			owner,
			new Map([...checked].map(([id, missing]) => [id, missing || null])),
		);
	} catch (error) {
		console.error("[connections] Missing permissions were not saved", {
			exception: safeExceptionTopology(error),
		});
	}
}
