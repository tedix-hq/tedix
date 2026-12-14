/** Connection-resource access filtering for app tool lists. */

import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolveConnectionResourceAccess } from "@tedix/api-contract/utils/connection-resource-policy";
import { buildOrganizationConnectionInstancesStatement } from "./connection-instances";
import {
	buildOrganizationConnectionLimitsStatement,
	organizationConnectionAllowedResources,
} from "./connection-providers";
import type { DbClient } from "../client";
import { apps as schemaApps } from "../schema/apps";
import { appTools as schemaAppTools } from "../schema/tools";

type AppToolConfig = typeof schemaAppTools.$inferSelect.config;

type ConnectionToolCandidate<T extends { config: AppToolConfig }> = {
	tool: T;
	config: AppToolConfig;
	auth: Record<string, unknown> | undefined;
	providerId: string | undefined;
	instanceId: string | undefined;
	bypass: boolean;
};

function appConnectionToolCandidates<T extends { config: AppToolConfig }>(
	app: Pick<typeof schemaApps.$inferSelect, "organizationId" | "metadata">,
	tools: T[],
): ConnectionToolCandidate<T>[] {
	const defaults = app.metadata?.mcpConfig;
	return tools.map((tool) => {
		const config = tool.config;
		const authValue = config?.auth;
		const auth = isRecord(authValue) ? authValue : undefined;
		const ownProvider =
			typeof auth?.connectionId === "string" ? auth.connectionId : undefined;
		const providerId =
			defaults?.connectionProviderId ??
			(auth?.type === "connection" ? ownProvider : undefined);
		const inherited = Boolean(defaults?.connectionProviderId);
		const instanceId =
			typeof auth?.connectionInstanceId === "string"
				? auth.connectionInstanceId
				: inherited
					? defaults?.connectionInstanceId
					: undefined;
		const scope =
			defaults?.connectionScope ??
			auth?.credentialScope ??
			auth?.scope ??
			"tenant";
		return {
			tool,
			config,
			auth,
			providerId,
			instanceId,
			bypass: !providerId || scope === "user",
		};
	});
}

type AppConnectionResourceAccess = {
	providerLimits: Map<
		string,
		ReturnType<
			typeof organizationConnectionAllowedResources
		>[number]["allowedResources"]
	>;
	instances: Map<
		string,
		Awaited<
			ReturnType<typeof buildOrganizationConnectionInstancesStatement>
		>[number]
	>;
};

const connectionInstanceKey = (providerId: string, id: string) =>
	JSON.stringify([providerId, id]);

type ConnectionAccessNeed = {
	providerIds: Set<string>;
	pairs: Map<string, { providerId: string; id: string }>;
};

/**
 * Provider limits and instance rows for every organization that needs them,
 * in one round trip: one organizations read and one instance read across all
 * organizations, batched together. A missing organization fails closed.
 */
async function loadAppConnectionResourceAccess(
	db: DbClient,
	needs: ReadonlyMap<string, ConnectionAccessNeed>,
): Promise<Map<string, AppConnectionResourceAccess>> {
	const out = new Map<string, AppConnectionResourceAccess>();
	if (!needs.size) return out;
	const triples = [...needs].flatMap(([organizationId, need]) =>
		[...need.pairs.values()].map((pair) => ({ organizationId, ...pair })),
	);
	const limitsRead = buildOrganizationConnectionLimitsStatement(db, [
		...needs.keys(),
	]);
	const [organizationRows, instanceRows] = triples.length
		? await db.batch([
				limitsRead,
				buildOrganizationConnectionInstancesStatement(db, triples),
			])
		: [await limitsRead, []];
	const organizationById = new Map(
		organizationRows.map((row) => [row.organizationId, row]),
	);
	for (const [organizationId, need] of needs) {
		const policies = organizationConnectionAllowedResources(
			organizationById.get(organizationId),
			[...need.providerIds],
		);
		out.set(organizationId, {
			providerLimits: new Map(
				policies.map((row) => [row.providerId, row.allowedResources]),
			),
			instances: new Map(
				instanceRows
					.filter((row) => row.organizationId === organizationId)
					.map((row) => [connectionInstanceKey(row.providerId, row.id), row]),
			),
		});
	}
	return out;
}

function applyAppConnectionResourceAccess<T extends { config: AppToolConfig }>(
	candidates: ConnectionToolCandidate<T>[],
	access: AppConnectionResourceAccess,
): T[] {
	return candidates
		.filter(({ config, auth, providerId, instanceId, bypass }) => {
			if (bypass || !providerId) return true;
			const allowedResources = access.providerLimits.get(providerId) ?? null;
			const effectiveConfig =
				auth?.type && auth.type !== "connection"
					? config
					: {
							...config,
							auth: { ...auth, type: "connection", connectionId: providerId },
						};
			if (
				!resolveConnectionResourceAccess({
					allowedResources,
					providerId,
					config: effectiveConfig,
				}).allowed
			)
				return false;
			if (!instanceId) return true;
			const instance = access.instances.get(
				connectionInstanceKey(providerId, instanceId),
			);
			return Boolean(
				instance &&
				resolveConnectionResourceAccess({
					allowedResources,
					additionalLimits: [instance.allowedResources],
					providerId,
					config: effectiveConfig,
				}).allowed,
			);
		})
		.map((candidate) => candidate.tool);
}

/** Apply the execution resolver to the tools offered by discovery and skill binding. */
export async function filterAppConnectionResourceTools<
	T extends { config: AppToolConfig },
>(
	db: DbClient,
	app: Pick<typeof schemaApps.$inferSelect, "organizationId" | "metadata">,
	tools: T[],
): Promise<T[]> {
	const [filtered] = await filterAppConnectionResourceToolsForApps(db, [
		{ app, tools },
	]);
	return filtered ?? tools;
}

/**
 * Batched {@link filterAppConnectionResourceTools}: at most one round trip for
 * every app and organization together. Per-app evaluation is unchanged.
 */
export async function filterAppConnectionResourceToolsForApps<
	T extends { config: AppToolConfig },
>(
	db: DbClient,
	entries: ReadonlyArray<{
		app: Pick<typeof schemaApps.$inferSelect, "organizationId" | "metadata">;
		tools: T[];
	}>,
): Promise<T[][]> {
	const prepared = entries.map(({ app, tools }) => ({
		app,
		tools,
		candidates: appConnectionToolCandidates(app, tools),
	}));
	const needs = new Map<string, ConnectionAccessNeed>();
	for (const { app, candidates } of prepared) {
		const tenant = candidates.filter((candidate) => !candidate.bypass);
		if (!tenant.length) continue;
		let need = needs.get(app.organizationId);
		if (!need) {
			need = { providerIds: new Set(), pairs: new Map() };
			needs.set(app.organizationId, need);
		}
		for (const candidate of tenant) {
			if (candidate.providerId) need.providerIds.add(candidate.providerId);
			if (candidate.providerId && candidate.instanceId) {
				const pair = {
					providerId: candidate.providerId,
					id: candidate.instanceId,
				};
				need.pairs.set(connectionInstanceKey(pair.providerId, pair.id), pair);
			}
		}
	}
	const accessByOrg = await loadAppConnectionResourceAccess(db, needs);
	return prepared.map(({ app, tools, candidates }) => {
		if (!candidates.some((candidate) => !candidate.bypass)) return tools;
		return applyAppConnectionResourceAccess(
			candidates,
			accessByOrg.get(app.organizationId)!,
		);
	});
}
