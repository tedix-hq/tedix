import { isRecord } from "@tedix/api-contract/utils/is-record";
import { aggregateAndPrefixTools } from "../aggregate-surface";
import {
	applyHostConnectionDefaultsToAggregateEntries,
	withAggregateHostOrganization,
} from "../aggregate-host-defaults";
import { ensurePlatformOperatorAggregateApps } from "./platform-operator-aggregation";
import { getApiClient } from "../lib/api-client";
import type { AppTool } from "./server-context";
import type { AggregateTediEntry } from "./aggregate-tedis-shared";
import { shouldExposeHomeSurface } from "./home-surface";

export type PrepareMountInput = {
	organizationId: string;
	rootAppId: string;
	mountedToolId: string;
	env: CloudflareEnv;
	ctx?: { waitUntil: (promise: Promise<unknown>) => void };
	/**
	 * Tedis the current request mounted by default on `rootAppId`, already past
	 * the ownership rule for its caller. Only these resolve a tool that no stored
	 * `aggregateTedis` entry serves; nothing is looked up by slug without a caller.
	 */
	requestTedis?: {
		rootAppId: string;
		entries: readonly AggregateTediEntry[];
	};
};

/** Resolve an organization gateway mount without any aggregate cache tier. */
export async function resolveFreshPolicyMount(input: PrepareMountInput) {
	const resolved = await resolvePolicyMountPath(input);
	return resolved?.sourceKind === "foreign-source" ? null : resolved;
}

/**
 * Like `resolveFreshPolicyMount`, but also reports a mount whose source app this
 * organization cannot see, such as a shared provider app another organization owns.
 * No tenant policy can be prepared for such a source.
 *
 * One traversal per request per mounted tool: a Code Mode program's inner
 * calls share the request's tool snapshot (`loadedTools` is fixed at request
 * start), so re-resolving the same mount on every inner call only multiplies
 * full-catalog reads — enough to exhaust the Worker on a dozen page-sized
 * calls. The allow/deny decision is still evaluated fresh per call; only the
 * mount identity lookup is shared inside the request. Callers without an
 * execution context bypass the memo.
 */
const policyMountPathCache = new WeakMap<
	object,
	Map<string, ReturnType<typeof resolvePolicyMountPathFresh>>
>();

export function resolvePolicyMountPath(input: PrepareMountInput) {
	if (!input.ctx) return resolvePolicyMountPathFresh(input);
	let byKey = policyMountPathCache.get(input.ctx);
	if (!byKey) {
		byKey = new Map();
		policyMountPathCache.set(input.ctx, byKey);
	}
	const key = `${input.organizationId}:${input.rootAppId}:${input.mountedToolId}`;
	let pending = byKey.get(key);
	if (!pending) {
		pending = resolvePolicyMountPathFresh(input);
		byKey.set(key, pending);
		// A failed traversal must not poison the rest of the request.
		pending.catch(() => {
			if (byKey.get(key) === pending) byKey.delete(key);
		});
	}
	return pending;
}

async function resolvePolicyMountPathFresh(input: PrepareMountInput) {
	const client = getApiClient({
		serviceFetch: input.env.API_SERVICE,
		orgId: input.organizationId,
	});
	const root = await client.apps.getPolicyMountMetadata({
		appId: input.rootAppId,
	});
	if (!root.app || root.app.organizationId !== input.organizationId)
		return null;
	const { buildHomeSurfaceTools } = await import("./home-surface-tools");
	const homeTools = buildHomeSurfaceTools();
	const home = shouldExposeHomeSurface({
		appSlug: root.app.slug,
		metadata: root.app.metadata,
	})
		? homeTools.find((tool) => tool.toolId === input.mountedToolId)
		: undefined;
	const aggregateTedis = root.app.metadata?.mcpConfig?.aggregateTedis;
	let aggregateTediTools: AppTool[] | undefined;
	let aggregateTediClaimed = false;
	let aggregateTediUnresolved = false;
	const requestTedis =
		input.requestTedis?.rootAppId === input.rootAppId
			? input.requestTedis.entries
			: [];
	if (Array.isArray(aggregateTedis) || requestTedis.length > 0) {
		const { buildAggregateTediTools, sanitizeTediNamespace } =
			await import("./aggregate-tedis");
		const entries = (
			Array.isArray(aggregateTedis) ? aggregateTedis : []
		).filter(
			// Stored entries are full or collaboration; "turns" is request-local.
			(
				entry,
			): entry is AggregateTediEntry & {
				surface?: "full" | "collaboration";
			} =>
				isRecord(entry) &&
				typeof entry.slug === "string" &&
				entry.slug.length > 0,
		);
		const candidates = entries.filter((entry) =>
			input.mountedToolId.startsWith(`${sanitizeTediNamespace(entry)}__`),
		);
		aggregateTediClaimed = buildAggregateTediTools(candidates, input.env).some(
			(tool) => tool.toolId === input.mountedToolId,
		);
		const slugs = [...new Set(candidates.map((entry) => entry.slug))];
		if (slugs.length > 0) {
			const runtimeClient = getApiClient({
				serviceFetch: input.env.API_SERVICE,
				orgId: "system",
			});
			const runtimeRows = await runtimeClient.tedis.listRuntimeMetaBySlugs({
				slugs,
			});
			const activeBySlug = new Map(
				runtimeRows.data
					.filter(
						(row) =>
							row.organizationId === input.organizationId &&
							row.runtimeKind === "agent" &&
							row.runtimeState !== "archived" &&
							!["error", "paused", "provisioning"].includes(row.status ?? ""),
					)
					.map((row) => [row.slug, row] as const),
			);
			aggregateTediUnresolved = candidates.some(
				(entry) => !activeBySlug.has(entry.slug),
			);
			aggregateTediTools = buildAggregateTediTools(
				candidates.flatMap((entry) => {
					const row = activeBySlug.get(entry.slug);
					return row
						? [
								{
									...entry,
									tediId: row.id,
									organizationId: row.organizationId,
									runtimeKind: "agent" as const,
								},
							]
						: [];
				}),
				input.env,
			).filter((tool) => tool.toolId === input.mountedToolId);
		}
		// A default mount is hydrated and admitted for this caller by the request
		// that carries it, so its tool is built from that entry as it was mounted.
		// A stored entry for the same slug or namespace wins, as it does at mount.
		const requestTools = buildAggregateTediTools(
			requestTedis.filter(
				(entry) =>
					entry.surface === "turns" &&
					!!entry.tediId &&
					entry.organizationId === input.organizationId &&
					input.mountedToolId.startsWith(`${sanitizeTediNamespace(entry)}__`) &&
					!entries.some(
						(stored) =>
							stored.slug === entry.slug ||
							sanitizeTediNamespace(stored) === sanitizeTediNamespace(entry),
					),
			),
			input.env,
		).filter((tool) => tool.toolId === input.mountedToolId);
		if (requestTools.length > 0) {
			aggregateTediClaimed = true;
			aggregateTediTools = [...(aggregateTediTools ?? []), ...requestTools];
		}
	}
	const surface = await aggregateAndPrefixTools(
		[
			{
				slug: root.app.slug,
				prefix: root.app.slug,
				organizationId: input.organizationId,
				organizationMount: true,
			},
		],
		input.env,
		new Set(),
		input.ctx as ExecutionContext | undefined,
		root.app.slug,
		{ value: "tenant-policy-fresh", cacheable: false },
		false,
		true,
		input.mountedToolId,
	);
	if (surface.degraded) return null;
	let matches = surface.tools.filter(
		(tool) => tool.toolId === input.mountedToolId,
	);
	if (matches.length === 0) {
		// Direct gateways serve their own rows and aggregate entries without
		// Connect's organization prefix. Rebuild that same server-owned layout.
		const config = root.app.metadata?.mcpConfig;
		const entries = applyHostConnectionDefaultsToAggregateEntries(
			ensurePlatformOperatorAggregateApps(
				root.app.slug,
				withAggregateHostOrganization(
					config?.aggregateApps ?? [],
					root.app.organizationId,
				),
			),
			config ?? null,
		);
		const direct = entries.length
			? await aggregateAndPrefixTools(
					entries,
					input.env,
					new Set([root.app.slug]),
					input.ctx as ExecutionContext | undefined,
					root.app.slug,
					{ value: "tenant-policy-fresh", cacheable: false },
					false,
					true,
					input.mountedToolId,
				)
			: { tools: [], degraded: false };
		if (direct.degraded) return null;
		const ownRows = root.tools.some(
			(tool) => tool.toolId === input.mountedToolId,
		)
			? await client.apps.getByIdWithTools({
					appId: input.rootAppId,
					toolIds: [input.mountedToolId],
				})
			: { tools: [] };
		matches = [
			...ownRows.tools.map((tool) => ({
				...tool,
				config: { ...tool.config, _sourceAppId: input.rootAppId },
				policyMountAppIds: [input.rootAppId],
			})),
			...direct.tools.map((tool) => ({
				...tool,
				policyMountAppIds: tool.policyMountAppIds
					? [input.rootAppId, ...tool.policyMountAppIds]
					: undefined,
			})),
		].filter((tool) => tool.toolId === input.mountedToolId);
	}
	if (home) {
		if (
			matches.length !== 0 ||
			aggregateTediClaimed ||
			aggregateTediUnresolved ||
			(aggregateTediTools?.length ?? 0) !== 0 ||
			root.tools.some(
				(stored) => stored.id === home.id || stored.toolId === home.toolId,
			)
		)
			return null;
		return {
			tool: home,
			sourceAppId: input.rootAppId,
			sourceToolId: home.toolId,
			mountAppIds: [input.rootAppId],
			sourceKind: "home-surface" as const,
		};
	}
	if (aggregateTediTools) {
		if (
			aggregateTediUnresolved ||
			aggregateTediTools.length !== 1 ||
			matches.length !== 0
		)
			return null;
		const tool = aggregateTediTools[0]!;
		if (
			root.tools.some(
				(stored) => stored.id === tool.id || stored.toolId === tool.toolId,
			)
		)
			return null;
		return {
			tool,
			sourceAppId: input.rootAppId,
			sourceToolId: tool.toolId,
			mountAppIds: [input.rootAppId],
			sourceKind: "aggregate-tedi" as const,
		};
	}
	if (matches.length !== 1) return null;
	const tool = matches[0]!;
	const mountAppIds = tool.policyMountAppIds;
	const sourceAppId = tool.config?._sourceAppId;
	if (
		typeof sourceAppId !== "string" ||
		!mountAppIds ||
		mountAppIds.length > 16 ||
		mountAppIds[0] !== input.rootAppId ||
		mountAppIds.at(-1) !== sourceAppId
	)
		return null;
	const mountedAppIds = [...new Set(mountAppIds)];
	const mountedApps = await Promise.all(
		mountedAppIds.map((appId) => client.apps.getPolicyMountMetadata({ appId })),
	);
	if (
		mountedApps.every((result, index) =>
			mountedAppIds[index] === sourceAppId
				? !result.app
				: result.app?.organizationId === input.organizationId,
		)
	)
		return {
			tool,
			sourceAppId,
			mountAppIds,
			sourceKind: "foreign-source" as const,
		};
	if (
		mountedApps.some(
			(result) =>
				!result.app || result.app.organizationId !== input.organizationId,
		)
	)
		return null;
	const source = mountedApps.find((result) => result.app?.id === sourceAppId);
	if (!source) return null;
	const sourceTool = source.tools.find((row) => row.id === tool.id);
	if (
		!source.app ||
		source.app.organizationId !== input.organizationId ||
		!sourceTool ||
		!sourceTool.toolId ||
		homeTools.some((home) => home.id === sourceTool.id)
	)
		return null;
	return {
		tool,
		sourceAppId,
		sourceToolId: sourceTool.toolId,
		mountAppIds,
		sourceKind: "app-tool" as const,
	};
}
