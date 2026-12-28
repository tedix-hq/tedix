import { ConnectionProviderSchema } from "@tedix/api-contract/schemas/connections";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	buildConnectionProviderMaps,
	listConnectionProviders,
} from "@tedix/db/queries/connection-providers";
import { listPeopleDueForAccountCheck } from "@tedix/db/queries/personal-connection-records";
import { getDescopeManagement } from "../lib/descope-management";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { createContext } from "../rpc/context";
import {
	checkPersonalAccounts,
	pacedLookups,
} from "../rpc/routers/connections/personal-account-problems";
import { inferOutboundConnectionType } from "../rpc/routers/connections/url-and-scopes";

const PermissionProviderSchema = ConnectionProviderSchema.pick({
	appId: true,
	name: true,
	enabled: true,
	availableScopes: true,
	supportedScopes: true,
	credentialProfile: true,
});

const RECHECK_MS = 6 * 60 * 60 * 1_000;
/**
 * Descope allows 800 token lookups a minute, and people's own requests share
 * them: https://docs.descope.com/rate-limiting#outbound-apps. This is 300.
 */
const LOOKUP_INTERVAL_MS = 200;
/** After this many lookups, the remaining people wait for the next run. */
const LOOKUPS_PER_RUN = 400;

/**
 * Pages show expired personal accounts from a record. Using an account updates
 * it at once; this finds the accounts that expired, or that lack a permission,
 * while nobody used them.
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
		const [apps, templates] = await Promise.all([
			client.management.outboundApplication.loadAllApplications(),
			listConnectionProviders(coreDb(env)),
		]);
		if (!apps.ok || !apps.data)
			throw new Error("Connection providers could not be listed");
		const everyProvider = apps.data
			// Descope calls every app "oauth", so only its settings tell.
			.filter(
				(app) =>
					inferOutboundConnectionType({ ...app, appType: undefined }) ===
					"oauth",
			)
			.map(({ id }) => id);
		const { byDescopeAppId } = buildConnectionProviderMaps(templates);
		// Only a page of an organization knows what its own provider needs.
		const providers = new Map(
			apps.data.flatMap(({ id, name, defaultScopes }) => {
				const template = byDescopeAppId.get(id);
				if (!template) return [];
				const { supportedScopes, credentialProfile } = template;
				const availableScopes =
					(defaultScopes?.length
						? defaultScopes
						: credentialProfile?.defaultScopes) ?? [];
				return [
					[
						id,
						PermissionProviderSchema.parse({
							appId: id,
							name,
							enabled: true,
							availableScopes,
							supportedScopes,
							credentialProfile,
						}),
					] as const,
				];
			}),
		);
		const lookups = pacedLookups(LOOKUP_INTERVAL_MS);
		const counts = { people: 0, failed: 0 };
		for (const { userId, unchecked } of people) {
			if (lookups.refused || lookups.started >= LOOKUPS_PER_RUN) break;
			counts.people++;
			try {
				const result = await checkPersonalAccounts(
					context,
					userId,
					unchecked ?? everyProvider,
					new Date(scheduledTime).toISOString(),
					lookups,
					providers,
				);
				counts.failed += result.failed;
			} catch (error) {
				console.error("[connections] A person's accounts were not checked", {
					exception: safeExceptionTopology(error),
				});
			}
		}
		console.log(
			JSON.stringify({
				event: "personal_connection_checks",
				due: people.length,
				...counts,
				checked: lookups.started,
				refused: lookups.refused,
			}),
		);
	} catch (error) {
		console.error("[connections] Personal account check stopped", {
			exception: safeExceptionTopology(error),
		});
	}
}
