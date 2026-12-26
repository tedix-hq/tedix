import { coreDb } from "@tedix/db/core-store/scope";
import { listPeopleDueForAccountCheck } from "@tedix/db/queries/personal-connection-records";
import { getDescopeManagement } from "../lib/descope-management";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { createContext } from "../rpc/context";
import { checkPersonalAccounts } from "../rpc/routers/connections/personal-account-problems";
import { inferOutboundConnectionType } from "../rpc/routers/connections/url-and-scopes";

const RECHECK_MS = 6 * 60 * 60 * 1_000;
/** Lookups one run may start; the rest of the people wait for the next run. */
const LOOKUPS_PER_RUN = 1_000;

/**
 * Pages show expired personal accounts from a record. Using an account updates
 * it at once; this finds the accounts that expired while nobody used them.
 */
export async function checkPersonalConnections(
	env: CloudflareEnv,
	scheduledTime: number,
) {
	const client = getDescopeManagement(env);
	if (!client) return;
	try {
		const people = await listPeopleDueForAccountCheck(
			coreDb(env),
			new Date(scheduledTime - RECHECK_MS).toISOString(),
			200,
		);
		if (!people.length) return;
		const context = createContext(
			new Request("https://api.internal/personal-connection-checks"),
			env,
		);
		context.authType = "service-binding";
		let everyProvider: string[] | undefined;
		if (people.some(({ checkedBefore }) => !checkedBefore)) {
			const apps =
				await client.management.outboundApplication.loadAllApplications();
			if (!apps.ok || !apps.data)
				throw new Error("Connection providers could not be listed");
			everyProvider = apps.data
				// Descope calls every app "oauth", so only its settings tell.
				.filter(
					(app) =>
						inferOutboundConnectionType({ ...app, appType: undefined }) ===
						"oauth",
				)
				.map(({ id }) => id);
		}
		const counts = { people: 0, checked: 0, failed: 0 };
		for (const { userId, checkedBefore } of people) {
			if (counts.checked >= LOOKUPS_PER_RUN) break;
			counts.people++;
			try {
				const result = await checkPersonalAccounts(
					context,
					userId,
					checkedBefore ? undefined : everyProvider,
					new Date(scheduledTime).toISOString(),
				);
				counts.checked += result.checked;
				counts.failed += result.failed;
			} catch (error) {
				console.error("[connections] A person's accounts were not checked", {
					exception: safeExceptionTopology(error),
				});
			}
		}
		console.log(
			JSON.stringify({ event: "personal_connection_checks", ...counts }),
		);
	} catch (error) {
		console.error("[connections] Personal account check stopped", {
			exception: safeExceptionTopology(error),
		});
	}
}
