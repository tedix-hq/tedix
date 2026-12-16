import type {
	AggregateAppEntry,
	AggregatedMcpSurface,
	InternalAppTool,
} from "./aggregate-types";
import { readAggregateActivationEpoch } from "./aggregate-activation-epoch";
import { compileDiscoveryShard } from "./aggregate-discovery-shards";
import { withAggregateConnectionProvider } from "./aggregate-host-defaults";
import {
	isAggregateSourceVisited,
	resolveUpstreamToolsInternally,
} from "./aggregate-internal-tools";
import { prefetchAggregateEntries } from "./aggregate-prefetch";
import {
	aggregateSurfaceCache,
	aggregateSurfaceInFlight,
	aggregateRevalidateInFlight,
	aggregateSurfaceCacheKey,
	claimAggregateRevalidationLease,
	touchAggregateSurface,
	rememberAggregateSurface,
	serializeAggregateSnapshot,
	aggregateSnapshotStream,
	readAggregateL2,
	writeAggregateL2,
	readAggregateR2,
	writeAggregateR2,
	emitAggregateCacheMetric,
	joinAggregateLoad,
} from "./aggregate-surface-cache";
import { StepBudgetExceededError, trackInFlightLoad } from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
import {
	mountedAppToolScopes,
	organizationAppNamespace,
	organizationMountToolScopes,
	isOrganizationMountNamespace,
} from "./mcp/aggregate-namespaces";
import { ensurePlatformOperatorAggregateApps } from "./mcp/platform-operator-aggregation";
import { isPlatformAudienceTool } from "@tedix/mcp-shared/auth/tool-scopes";

const log = createMcpLogger("mcp.router");

// Degrade-on-flap: cap how long a single aggregate app's upstream resolution may
// hold the whole surface. A healthy cold init resolves every app in a few
// seconds (slowest ~4.5s, see `_cm:"aggregate"` logs); under the documented
// remote-binding flap a stuck app quantizes at n×~48s and would otherwise block
// the entire `Promise.all`. When an entry exceeds this, it is dropped as a
// degraded partial (surface returns with the healthy apps + `degraded:true`)
// instead of stalling discovery to the ~100s edge 524.
const AGGREGATE_ENTRY_TIMEOUT_MS = 12_000;
const AGGREGATE_LOAD_WEDGE_EVICT_MS = 45_000;
const requestRevalidations = new WeakMap<object, Set<string>>();
const foregroundResponses = new WeakMap<
	ExecutionContext,
	{ ready: Promise<void>; revalidationScheduled: boolean }
>();

export function aggregateForegroundReady(
	ctx: ExecutionContext,
): Promise<void> | undefined {
	return foregroundResponses.get(ctx)?.ready;
}

/** Give the response's tool hydration and cache reads priority over stale refreshes. */
export async function deferAggregateRevalidation(
	ctx: ExecutionContext,
	respond: () => Promise<Response>,
): Promise<Response> {
	const ready = Promise.withResolvers<void>();
	foregroundResponses.set(ctx, {
		ready: ready.promise,
		revalidationScheduled: false,
	});
	try {
		return await respond();
	} finally {
		foregroundResponses.delete(ctx);
		ready.resolve();
	}
}

// Background rebuild after a stale L2/L3 serve; refreshes L1 + L2 + L3. Single-
// flight per key; failures are swallowed (the stale entry remains until hard TTL).
async function revalidateAggregate(
	cacheKey: string,
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	activationEpoch: string,
	rootSlug?: string,
	visited: Set<string> = new Set(),
	ctx?: ExecutionContext,
	retain = visited.size === 0,
	retainNested = false,
	cacheEvent:
		| "l2_stale_revalidate"
		| "r2_stale_revalidate" = "l2_stale_revalidate",
): Promise<void> {
	if (ctx) {
		const seen = requestRevalidations.get(ctx) ?? new Set<string>();
		if (seen.has(cacheKey)) return;
		seen.add(cacheKey);
		requestRevalidations.set(ctx, seen);
		const foreground = foregroundResponses.get(ctx);
		if (foreground) {
			if (foreground.revalidationScheduled) return;
			foreground.revalidationScheduled = true;
			await foreground.ready;
		}
	}
	// One background rebuild per isolate at a time. Each rebuild holds a fresh
	// graph plus its serialized snapshot beside the surfaces being served; on
	// 2026-10-27 one connect request started seven at once and crossed 128 MB.
	// Other stale keys keep serving their snapshot until a later request.
	if (aggregateRevalidateInFlight.size > 0) return;
	aggregateRevalidateInFlight.add(cacheKey);
	try {
		// Another isolate in this colo is already rebuilding this key.
		if (!(await claimAggregateRevalidationLease(cacheKey))) return;
		console.log(JSON.stringify({ _cm: "aggregate", event: cacheEvent }));
		emitAggregateCacheMetric(env, { cacheEvent, appSlug: rootSlug });
		const rebuilt = revalidatedSnapshot(
			cacheKey,
			await aggregateAndPrefixToolsUncached(
				entries,
				env,
				visited,
				"revalidate",
				rootSlug,
				activationEpoch,
				true,
				ctx,
				retainNested,
			),
		);
		if (rebuilt) {
			const { snapshot, unchanged, toolCount } = rebuilt;
			rememberAggregateSurface(
				cacheKey,
				rebuilt.surface,
				retain,
				snapshot.generation,
			);
			const l2Write = writeAggregateL2(cacheKey, snapshot, ctx);
			// The freshness probe for unchanged snapshots was timing out
			// alongside L2 puts. Finish L2 before starting that probe.
			if (unchanged) await l2Write;
			await Promise.all([
				l2Write,
				visited.size === 0
					? writeAggregateR2(env, cacheKey, snapshot, rootSlug, toolCount, {
							skipIfFresh: unchanged,
							ctx,
						})
					: undefined,
			]);
			console.log(JSON.stringify({ _cm: "aggregate", event: "revalidated" }));
			emitAggregateCacheMetric(env, {
				cacheEvent: "revalidated",
				appSlug: rootSlug,
				toolCount,
			});
		}
	} catch (error) {
		log.warn("Aggregate background revalidation failed", {
			event: "aggregate.revalidation_failed",
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	} finally {
		aggregateRevalidateInFlight.delete(cacheKey);
	}
}

// An unchanged rebuild keeps the object this isolate already serves, so
// revision-owned catalog projections stay valid, and its writes stream from
// that object so the rebuilt graph can be released before they run.
function revalidatedSnapshot(cacheKey: string, fresh: AggregatedMcpSurface) {
	if (fresh.degraded) return null;
	const snapshot = serializeAggregateSnapshot(fresh);
	const current = aggregateSurfaceCache.get(cacheKey);
	const unchanged = current?.generation === snapshot.generation;
	const surface = unchanged ? current.result : fresh;
	return {
		surface,
		snapshot: unchanged
			? { ...snapshot, body: () => aggregateSnapshotStream(surface) }
			: snapshot,
		unchanged,
		toolCount: fresh.tools.length,
	};
}

export function aggregateAndPrefixTools(
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	visited: Set<string> = new Set(),
	ctx?: ExecutionContext,
	// Root app slug (e.g. "tedix-unified") for cache-effectiveness telemetry, so
	// ae rows attribute hits/misses to a specific surface instead of inferring
	// from appCount.
	rootSlug?: string,
	activation?: { value: string; cacheable: boolean },
	cacheSnapshot = true,
	// Only a fully uncached traversal can produce policy provenance.
	capturePolicyMountPath = false,
	policyToolId?: string,
): Promise<AggregatedMcpSurface> {
	return aggregateAndPrefixToolsCached(
		entries,
		env,
		visited,
		ctx,
		rootSlug,
		activation,
		cacheSnapshot,
		false,
		capturePolicyMountPath,
		policyToolId,
	);
}

async function aggregateAndPrefixToolsCached(
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	visited: Set<string> = new Set(),
	ctx?: ExecutionContext,
	rootSlug?: string,
	activation?: { value: string; cacheable: boolean },
	cacheSnapshot = true,
	// Set for nested graphs of a transient root; see rememberAggregateSurface.
	retainNested = false,
	capturePolicyMountPath = false,
	policyToolId?: string,
): Promise<AggregatedMcpSurface> {
	// Worker versions do not change D1 tool contracts. Reuse durable snapshots
	// across deploys; projection activation still fences changed tool schemas.
	const activationState =
		activation ?? (await readAggregateActivationEpoch(env, ctx));
	const activationEpoch = activationState.value;
	if (capturePolicyMountPath && activationState.cacheable)
		throw new Error("Policy mount provenance requires a fresh traversal");
	if (policyToolId && (!capturePolicyMountPath || activationState.cacheable))
		throw new Error(
			"Targeted policy lookup requires a fresh provenance traversal",
		);
	if (policyToolId) {
		const separator = policyToolId.indexOf("__");
		const prefix = policyToolId.slice(0, separator);
		entries =
			separator < 0
				? []
				: entries.filter(
						(entry) =>
							(entry.prefix ?? entry.slug) === prefix ||
							(entry.organizationMount &&
								isOrganizationMountNamespace(
									entry.prefix ?? entry.slug,
									prefix.replace(/[^a-zA-Z0-9_]/g, "_"),
								)),
					);
	}
	const cacheKey = aggregateSurfaceCacheKey(
		entries,
		undefined,
		activationEpoch,
		visited,
	);
	if (!activationState.cacheable) {
		return aggregateAndPrefixToolsUncached(
			entries,
			env,
			visited,
			"cold",
			rootSlug,
			activationEpoch,
			false,
			ctx,
			false,
			capturePolicyMountPath,
			policyToolId,
		);
	}
	const retain = visited.size === 0 || retainNested;
	// Transient index builders release nested schema graphs between organizations.
	const nestedRetained = retainNested && cacheSnapshot;
	// Consent-composed roots duplicate shared schemas across organizations when
	// serialized. Keep source-app caches and in-flight sharing, but do not retain
	// or deserialize the combined catalog in any snapshot tier.
	// An expired entry stays mapped as a reuse reference: when the durable tier
	// holds the same generation, the load reuses it instead of parsing the
	// snapshot. Writes prune expired entries; the row budget releases them
	// regardless.
	const cached =
		cacheSnapshot && retain ? aggregateSurfaceCache.get(cacheKey) : undefined;
	if (cached && cached.expiresAt > Date.now()) {
		touchAggregateSurface(cacheKey);
		return cached.result;
	}

	const loadPromise = (async () => {
		// L2 (durable, cross-isolate) before the expensive live rebuild.
		const l2 = cacheSnapshot
			? await readAggregateL2(cacheKey, { reuse: cached, ctx })
			: null;
		if (l2) {
			rememberAggregateSurface(cacheKey, l2.surface, retain, l2.generation);
			if (l2.stale) {
				// Stale-while-revalidate: serve now, refresh in the background.
				const job = revalidateAggregate(
					cacheKey,
					entries,
					env,
					activationEpoch,
					rootSlug,
					visited,
					ctx,
					retain,
					nestedRetained,
				);
				if (ctx) ctx.waitUntil(job);
				else void job.catch(() => {});
			} else {
				console.log(JSON.stringify({ _cm: "aggregate", event: "l2_hit" }));
				emitAggregateCacheMetric(env, {
					cacheEvent: "l2_hit",
					appSlug: rootSlug,
				});
			}
			return l2.surface;
		}
		// L3 (durable, global across colos) before the expensive live rebuild.
		// Only root surfaces are persisted in R2 (see writeAggregateR2 below), so
		// nested `visited`-scoped keys skip R2 reads as well as writes.
		const l3 =
			cacheSnapshot && visited.size === 0
				? await readAggregateR2(env, cacheKey, {
						reuse: cached,
						promoteToL2: true,
						ctx,
					})
				: null;
		if (l3) {
			rememberAggregateSurface(cacheKey, l3.surface, retain, l3.generation);
			if (l3.stale) {
				const job = revalidateAggregate(
					cacheKey,
					entries,
					env,
					activationEpoch,
					rootSlug,
					visited,
					ctx,
					retain,
					nestedRetained,
					"r2_stale_revalidate",
				);
				if (ctx) ctx.waitUntil(job);
				else void job.catch(() => {});
			} else {
				console.log(JSON.stringify({ _cm: "aggregate", event: "r2_hit" }));
				emitAggregateCacheMetric(env, {
					cacheEvent: "r2_hit",
					appSlug: rootSlug,
				});
			}
			return l3.surface;
		}
		const result = await aggregateAndPrefixToolsUncached(
			entries,
			env,
			visited,
			"cold",
			rootSlug,
			activationEpoch,
			true,
			ctx,
			nestedRetained,
		);
		if (!cacheSnapshot) return result;
		if (!result.degraded) {
			const snapshot = serializeAggregateSnapshot(result);
			rememberAggregateSurface(cacheKey, result, retain, snapshot.generation);
			// Persist only the composed root in R2 to limit concurrent writes.
			const writes = Promise.all([
				writeAggregateL2(cacheKey, snapshot, ctx),
				visited.size === 0
					? writeAggregateR2(
							env,
							cacheKey,
							snapshot,
							rootSlug,
							result.tools.length,
							{ ctx },
						)
					: undefined,
			]);
			ctx?.waitUntil(writes);
			return result;
		}
		// Stale-beats-degraded: a degraded cold rebuild (upstream entries dropped —
		// typically the API service binding mid-deploy) silently served a toy
		// surface, so Code Mode namespaces "disappeared" ("skills is not defined").
		// Prefer any previously-known full surface from R2, however old, and let a
		// background revalidate replace it once upstreams recover. The degraded
		// build is served only when no full surface has ever been cached.
		const expired =
			visited.size === 0
				? await readAggregateR2(env, cacheKey, {
						allowExpired: true,
						ctx,
					})
				: null;
		if (expired) {
			console.warn(
				JSON.stringify({
					_cm: "aggregate",
					event: "degraded_stale_fallback",
					degradedToolCount: result.tools.length,
					staleToolCount: expired.surface.tools.length,
				}),
			);
			emitAggregateCacheMetric(env, {
				cacheEvent: "degraded_stale_fallback",
				appSlug: rootSlug,
				toolCount: expired.surface.tools.length,
			});
			rememberAggregateSurface(
				cacheKey,
				expired.surface,
				retain,
				expired.generation,
			);
			const job = revalidateAggregate(
				cacheKey,
				entries,
				env,
				activationEpoch,
				rootSlug,
				visited,
				ctx,
				retain,
				nestedRetained,
			);
			if (ctx) ctx.waitUntil(job);
			else void job.catch(() => {});
			return expired.surface;
		}
		return result;
	})();

	// Wedge eviction: if the load somehow never settles despite every await
	// inside it being budgeted, drop it from the dedupe map so the next request
	// rebuilds fresh instead of joining a poisoned promise.
	trackInFlightLoad(aggregateSurfaceInFlight, cacheKey, loadPromise, {
		step: "aggregate_surface_in_flight",
		wedgeEvictMs: AGGREGATE_LOAD_WEDGE_EVICT_MS,
		resource: rootSlug,
	});
	return joinAggregateLoad(
		loadPromise,
		cacheKey,
		env,
		rootSlug,
		"cold",
		undefined,
		cacheSnapshot,
		visited.size > 0,
		ctx,
	);
}

async function aggregateAndPrefixToolsUncached(
	entries: AggregateAppEntry[],
	env: CloudflareEnv,
	visited: Set<string> = new Set(),
	// "cold" = a real cold miss (L1+L2+L3 all missed); "revalidate" = a background
	// SWR refresh (which emits its own `revalidated` metric). Only "cold" emits the
	// `cold_rebuild` metric, so the cold-miss rate isn't inflated by revalidations.
	reason: "cold" | "revalidate" = "cold",
	rootSlug?: string,
	activationEpoch = "direct",
	cacheable = true,
	ctx?: ExecutionContext,
	retainNested = false,
	capturePolicyMountPath = false,
	policyToolId?: string,
): Promise<AggregatedMcpSurface> {
	// Per-stage timing: aggregate hydration is the dominant Code Mode cold-start
	// cost (live D1/service-binding fan-out across the aggregate apps). Time each
	// upstream resolution and emit a `_cm:"aggregate"` summary at the top level so
	// slow cold inits are diagnosable from logs without guesswork (pairs with the
	// existing `_cm:"rpc"`/`_cm:"exec"` lines). Only the top frame (visited.size
	// === 0) logs; nested recursion contributes timings but stays quiet.
	const aggregateStart = Date.now();
	if (cacheable) {
		await prefetchAggregateEntries(entries, env, visited, activationEpoch, ctx);
	}
	const entryTimings: Array<{ slug: string; resolveMs: number }> = [];
	const results = await Promise.all(
		entries.map(async (entry) => {
			// Cycle guard: skip if this source is already on the resolution stack.
			if (isAggregateSourceVisited(visited, entry)) {
				console.warn(
					`[aggregate] Cycle detected: ${entry.appId ?? entry.slug} already in [${[...visited].join(", ")}], skipping`,
				);
				return { tools: [], resources: [], resourceTemplates: [], prompts: [] };
			}
			const resolveStart = Date.now();
			// Soft per-entry timeout: race the upstream resolve against a deadline
			// that yields `null`. A timed-out (flapping) app is dropped as a degraded
			// partial via the existing resolutionFailed path below, so it cannot hold
			// the whole `Promise.all` open.
			let entryTimer: ReturnType<typeof setTimeout> | undefined;
			const resolved = await Promise.race([
				resolveUpstreamToolsInternally(
					entry,
					env,
					{
						endpointPrefixes: entry.endpointPrefixes,
						toolIds: entry.toolIds,
						...(entry.projection ? { projection: entry.projection } : {}),
					},
					activationEpoch,
					cacheable,
					ctx,
				).catch((error: unknown) => {
					// Joiners time out before the owner's resolve budget. Degrade this
					// entry just like the soft deadline instead of aborting discovery.
					if (error instanceof StepBudgetExceededError) return null;
					throw error;
				}),
				new Promise<null>((resolveTimeout) => {
					entryTimer = setTimeout(() => {
						console.warn(
							JSON.stringify({
								_cm: "aggregate",
								event: "entry_timeout",
								slug: entry.slug,
								timeoutMs: AGGREGATE_ENTRY_TIMEOUT_MS,
							}),
						);
						emitAggregateCacheMetric(env, {
							cacheEvent: "entry_timeout",
							appSlug: rootSlug,
							slug: entry.slug,
							totalMs: AGGREGATE_ENTRY_TIMEOUT_MS,
						});
						resolveTimeout(null);
					}, AGGREGATE_ENTRY_TIMEOUT_MS);
				}),
			]);
			if (entryTimer) clearTimeout(entryTimer);
			entryTimings.push({
				slug: entry.slug,
				resolveMs: Date.now() - resolveStart,
			});
			if (!resolved) {
				return {
					tools: [],
					resources: [],
					resourceTemplates: [],
					prompts: [],
					degraded: true,
				};
			}
			const {
				tools,
				appId: sourceAppId,
				appSlug: resolvedAppSlug,
				organizationId: sourceOrganizationId,
				upstreamMcpUrl,
				aggregateApps: nestedAggregateApps,
				tenantMcpBinding,
				connectionLabel: appConnectionLabel,
				connectionInstanceId: appConnectionInstanceId,
				connectionProviderId: appConnectionProviderId,
				connectionScope: appConnectionScope,
				connectionScopes: appConnectionScopes,
				catalogResources: appCatalogResources,
				catalogResourceTemplates: appCatalogResourceTemplates,
				catalogPrompts: appCatalogPrompts,
				forwardedQueryParams: appForwardedQueryParams,
				resolutionFailed,
				toolScopes: appToolScopes,
				embeddedHostDelegation: sourceEmbeddedHostDelegation,
			} = resolved;
			if (resolutionFailed) {
				return {
					tools: [],
					resources: [],
					resourceTemplates: [],
					prompts: [],
					degraded: true,
				};
			}
			const prefix = entry.prefix ?? entry.slug;
			const routingLabel = !appConnectionProviderId
				? (entry.inheritedRoutingLabel ?? appConnectionLabel ?? undefined)
				: undefined;
			const forwardedQueryParams =
				entry.forwardedQueryParams ?? appForwardedQueryParams ?? undefined;

			// A tool with no recorded write capability is withheld, not exposed:
			// the rule only ever admits what is positively known to be a read.
			const mountable = tools.filter(
				(tool) =>
					(!entry.readOnly || tool.writeCapability === "read") &&
					!(entry.tenantMount && isPlatformAudienceTool(tool)),
			);
			// The source app's current slug. An id-linked entry may still store the
			// slug the app had when it was linked.
			const sourceSlug = resolvedAppSlug ?? entry.slug;
			// Nested entries live in this source app's `aggregateApps`, so its
			// organization is their host for the id ownership rule. Without a
			// resolved organization an id-linked nested entry resolves to nothing.
			const nestedHostOrganizationId = sourceOrganizationId ?? undefined;
			const nestedEntries = ensurePlatformOperatorAggregateApps(
				sourceSlug,
				nestedAggregateApps ?? [],
			).map((sub) => {
				const binding =
					tenantMcpBinding?.sourceAppId === sub.appId &&
					tenantMcpBinding?.organizationId === sourceOrganizationId
						? tenantMcpBinding
						: undefined;
				const providerId =
					binding?.providerId ??
					entry.connectionProviderId ??
					sub.connectionProviderId ??
					appConnectionProviderId;
				const subAccount =
					(!sub.connectionProviderId ||
						sub.connectionProviderId === providerId) &&
					"connectionInstanceId" in sub
						? sub.connectionInstanceId
						: undefined;
				const appProviderMatches =
					!!appConnectionProviderId && appConnectionProviderId === providerId;
				const appAccount = appProviderMatches
					? appConnectionInstanceId
					: undefined;
				return {
					slug: sub.slug,
					...(typeof sub.appId === "string" && sub.appId
						? {
								appId: sub.appId,
								...(nestedHostOrganizationId
									? { hostOrganizationId: nestedHostOrganizationId }
									: {}),
							}
						: {}),
					organizationId: entry.organizationId,
					toolIds: sub.toolIds,
					endpointPrefixes: sub.endpointPrefixes,
					...(entry.projection ? { projection: entry.projection } : {}),
					readOnly: entry.readOnly === true || sub.readOnly === true,
					...(sub.tenantMount ? { tenantMount: true } : {}),
					// Apps inside a Connect organization mount keep their own
					// namespace; deeper nesting still groups under its parent.
					prefix: entry.organizationMount
						? organizationAppNamespace(prefix, sub)
						: prefix,
					connectionLabel:
						entry.connectionLabel ??
						sub.connectionLabel ??
						(appProviderMatches ? appConnectionLabel : undefined) ??
						undefined,
					inheritedRoutingLabel: routingLabel,
					connectionProviderId: providerId ?? undefined,
					connectionInstanceId:
						entry.connectionInstanceId ?? subAccount ?? appAccount,
					inheritedAccountDefault: entry.connectionInstanceId
						? entry.inheritedAccountDefault
						: !subAccount && Boolean(appAccount),
					connectionScope: entry.connectionInstanceId
						? entry.connectionScope
						: subAccount
							? sub.connectionScope
							: appAccount
								? (appConnectionScope ?? undefined)
								: (entry.connectionScope ??
									sub.connectionScope ??
									(appProviderMatches && !appConnectionInstanceId
										? appConnectionScope
										: undefined) ??
									undefined),
					connectionScopes:
						entry.connectionScopes ??
						sub.connectionScopes ??
						(appProviderMatches ? appConnectionScopes : undefined) ??
						undefined,
					...(binding
						? {
								tenantMcpBinding: binding,
								connectionInstanceId: appAccount,
								inheritedAccountDefault: Boolean(appAccount),
								connectionScope: appConnectionScope ?? undefined,
								connectionScopes: appConnectionScopes ?? undefined,
							}
						: {}),
					forwardedQueryParams:
						entry.forwardedQueryParams ??
						sub.forwardedQueryParams ??
						appForwardedQueryParams ??
						undefined,
				};
			});
			// Connect evaluates scopes against its own config. Carry the selected
			// organization's reviewed scopes to the namespaces Connect serves: the
			// gateway's per-app keys, and each mounted app's own per-tool keys.
			const entryToolScopes: Record<string, string[]> = {
				...(entry.organizationId && !entry.organizationMount
					? mountedAppToolScopes(
							prefix,
							mountable.map((tool) => tool.toolId),
							appToolScopes,
						)
					: {}),
				...(entry.organizationMount
					? organizationMountToolScopes(
							prefix,
							ensurePlatformOperatorAggregateApps(
								sourceSlug,
								nestedAggregateApps ?? [],
							),
							appToolScopes,
						)
					: {}),
			};
			const loadNestedSurface = () => {
				const nestedVisited = new Set(visited);
				// Record the source by current slug and by id so a cycle is caught
				// whichever way a descendant links back to it.
				if (!entry.appId) nestedVisited.add(entry.slug);
				nestedVisited.add(sourceSlug);
				if (sourceAppId) nestedVisited.add(sourceAppId);
				// Cold loads reuse nested L2 snapshots even for transient roots.
				// A refresh rebuilds from source definitions to avoid renewing
				// a parent from stale children or queueing their large L2 reads.
				if (reason === "revalidate")
					return aggregateAndPrefixToolsUncached(
						nestedEntries,
						env,
						nestedVisited,
						reason,
						undefined,
						activationEpoch,
						cacheable,
						ctx,
						retainNested,
					);
				return aggregateAndPrefixToolsCached(
					nestedEntries,
					env,
					nestedVisited,
					ctx,
					undefined,
					{ value: activationEpoch, cacheable },
					true,
					retainNested,
					capturePolicyMountPath,
					policyToolId,
				);
			};
			const prefixPolicyPath = (tools: InternalAppTool[]) =>
				capturePolicyMountPath
					? tools.map((tool) => ({
							...tool,
							policyMountAppIds:
								sourceAppId && tool.policyMountAppIds
									? [sourceAppId, ...tool.policyMountAppIds]
									: undefined,
						}))
					: tools;

			// D1 path: app has native tools stored in D1. A zero-tool proxy may
			// still expose the catalog resources/prompts inherited from its base app;
			// those surfaces must not prevent the nested aggregate below from loading
			// the base app's tools. The nested result carries the same catalog surface.
			if (
				mountable.length > 0 ||
				((!nestedAggregateApps || nestedAggregateApps.length === 0) &&
					(appCatalogResources.length > 0 ||
						appCatalogResourceTemplates.length > 0 ||
						appCatalogPrompts.length > 0))
			) {
				const effectiveLabel =
					entry.connectionLabel ??
					routingLabel ??
					appConnectionLabel ??
					undefined;
				const effectiveConnectionProviderId =
					entry.connectionProviderId ?? appConnectionProviderId ?? undefined;
				const inheritedAccount =
					effectiveConnectionProviderId === appConnectionProviderId
						? appConnectionInstanceId
						: undefined;
				const effectiveConnectionInstanceId =
					entry.connectionInstanceId ?? inheritedAccount;
				const effectiveConnectionScope = entry.connectionInstanceId
					? (entry.connectionScope ?? appConnectionScope ?? undefined)
					: inheritedAccount
						? (appConnectionScope ?? undefined)
						: (entry.connectionScope ??
							(appConnectionInstanceId ? undefined : appConnectionScope) ??
							undefined);
				const effectiveConnectionScopes =
					entry.connectionScopes ?? appConnectionScopes ?? undefined;
				const d1Tools = mountable.map((tool): InternalAppTool => {
					const existingConfig =
						typeof tool.config === "object" && tool.config !== null
							? (tool.config as Record<string, unknown>)
							: {};
					let aggregateConfig = withAggregateConnectionProvider(
						existingConfig,
						{
							connectionProviderId: effectiveConnectionProviderId,
							connectionScope: effectiveConnectionScope,
							connectionScopes: effectiveConnectionScopes,
						},
					);
					const binding = entry.tenantMcpBinding;
					if (
						existingConfig.tenantMcpEndpointRequired === true &&
						binding &&
						binding.sourceAppId === sourceAppId &&
						binding.organizationId === entry.hostOrganizationId
					) {
						aggregateConfig = {
							...aggregateConfig,
							mcpServerUrl: binding.endpoint,
							_tenantMcpBinding: binding,
							auth: {
								type: "connection",
								connectionId: binding.providerId,
								credentialScope: effectiveConnectionScope,
								scopes: effectiveConnectionScopes,
							},
						};
					}
					return {
						...tool,
						...(capturePolicyMountPath
							? { policyMountAppIds: sourceAppId ? [sourceAppId] : undefined }
							: {}),
						toolId: `${prefix}__${tool.toolId}`,
						title: `${prefix}__${tool.title}`,
						config: {
							...aggregateConfig,
							...(sourceAppId ? { _sourceAppId: sourceAppId } : {}),
							...(sourceEmbeddedHostDelegation
								? {
										_sourceEmbeddedHostDelegation: sourceOrganizationId ?? true,
									}
								: {}),
							_sourceAppSlug: sourceSlug,
							...(entry.organizationId
								? { _multiOrgOrganizationId: entry.organizationId }
								: {}),
							_sourceAuthRequired: tool.authRequired ?? false,
							_sourceVisibility: tool.visibility ?? "public",
							// _aggregateNamespace: when the aggregating entry sets `prefix`,
							// force resolveNamespace() to use it instead of deriving from
							// `endpoint`. Resolves namespace collisions when multiple
							// per-tenant proxies share the same endpoint domain (e.g.
							// several tenant content proxies all use `content/*`
							// endpoints).
							...(entry.prefix ? { _aggregateNamespace: entry.prefix } : {}),
							...(effectiveLabel !== undefined
								? { _aggregateConnectionLabel: effectiveLabel }
								: {}),
							...(effectiveConnectionInstanceId
								? {
										_aggregateConnectionInstanceId:
											effectiveConnectionInstanceId,
										_aggregateAccountSelectable:
											!entry.connectionInstanceId ||
											entry.inheritedAccountDefault === true,
									}
								: {}),
							...(forwardedQueryParams
								? { _forwardedQueryParams: forwardedQueryParams }
								: {}),
						},
					};
				});
				// A selected organization's unified gateway can own tools and also
				// aggregate source apps. Include both under its verified namespace.
				const nestedSurface =
					entry.organizationId && nestedEntries.length > 0
						? await loadNestedSurface()
						: null;

				return {
					tools: [...d1Tools, ...prefixPolicyPath(nestedSurface?.tools ?? [])],
					resources: [
						...appCatalogResources.map((resource) => ({
							...resource,
							connectionProviderId:
								effectiveConnectionProviderId ??
								resource.connectionProviderId ??
								null,
							connectionScope:
								effectiveConnectionScope ?? resource.connectionScope ?? null,
							connectionScopes:
								effectiveConnectionScopes ?? resource.connectionScopes ?? null,
						})),
						...(nestedSurface?.resources ?? []),
					],
					resourceTemplates: [
						...appCatalogResourceTemplates.map((template) => ({
							...template,
							connectionProviderId:
								effectiveConnectionProviderId ??
								template.connectionProviderId ??
								null,
							connectionScope:
								effectiveConnectionScope ?? template.connectionScope ?? null,
							connectionScopes:
								effectiveConnectionScopes ?? template.connectionScopes ?? null,
						})),
						...(nestedSurface?.resourceTemplates ?? []),
					],
					prompts: [
						...appCatalogPrompts.map((prompt) => ({
							...prompt,
							promptName: `${prefix}__${prompt.promptName}`,
							upstreamPromptName: prompt.promptName,
							connectionProviderId:
								effectiveConnectionProviderId ??
								prompt.connectionProviderId ??
								null,
							connectionScope:
								effectiveConnectionScope ?? prompt.connectionScope ?? null,
							connectionScopes:
								effectiveConnectionScopes ?? prompt.connectionScopes ?? null,
						})),
						...(nestedSurface?.prompts ?? []),
					],
					degraded: nestedSurface?.degraded,
					toolScopes: {
						...entryToolScopes,
						...nestedSurface?.toolScopes,
					},
					shardSource: nestedSurface ?? resolved,
				};
			}

			if (upstreamMcpUrl) {
				console.warn(
					`[aggregate] App ${entry.slug} has upstreamMcpUrl but no D1 app_tools; app-level upstream URL execution is disabled. Run catalog.sync_catalog_tools_to_app to sync tools.`,
				);
				return { tools: [], resources: [], resourceTemplates: [], prompts: [] };
			}

			// Nested-aggregate fallback: upstream has no tools and no upstreamMcpUrl,
			// but uses its own aggregateApps. Recurse, preserving this entry's prefix
			// (so all chained tools group under the top-level app's namespace) and
			// passing through the entry's connectionLabel (defaults to upstream's own
			// label if the entry didn't override). E.g. tedix-unified → cloudflare-tedix
			// (aggregateApps:[cloudflare]) → cloudflare D1 tools, prefixed cloudflare-tedix__*.
			if (nestedEntries.length > 0) {
				const nested = await loadNestedSurface();
				return {
					...nested,
					tools: prefixPolicyPath(nested.tools),
					toolScopes: { ...entryToolScopes, ...nested.toolScopes },
					shardSource: nested,
				};
			}

			return { tools: [], resources: [], resourceTemplates: [], prompts: [] };
		}),
	);
	// A fresh organization mount refreshes its compact discovery shard, so a
	// later namespace-free search can skip parsing this organization's graph.
	if (visited.size === 0 && cacheable && !capturePolicyMountPath) {
		results.forEach((result, index) => {
			const entry = entries[index]!;
			const source = (result as { shardSource?: object }).shardSource;
			if (!entry.organizationMount || !source || result.degraded) return;
			compileDiscoveryShard(
				env,
				entry,
				activationEpoch,
				source,
				{
					tools: result.tools,
					toolScopes:
						(result as { toolScopes?: Record<string, string[]> }).toolScopes ??
						{},
				},
				ctx,
			);
		});
	}
	const surface = {
		tools: results.flatMap((result) => result.tools),
		resources: results.flatMap((result) => result.resources),
		resourceTemplates: results.flatMap((result) => result.resourceTemplates),
		prompts: results.flatMap((result) => result.prompts),
		degraded: results.some((result) => result.degraded),
		toolScopes: Object.assign(
			{},
			...results.map(
				(result) =>
					(result as { toolScopes?: Record<string, string[]> }).toolScopes ??
					{},
			),
		) as Record<string, string[]>,
	};
	if (visited.size === 0) {
		const slowest = [...entryTimings]
			.sort((a, b) => b.resolveMs - a.resolveMs)
			.slice(0, 5);
		const totalMs = Date.now() - aggregateStart;
		console.log(
			JSON.stringify({
				_cm: "aggregate",
				totalMs,
				appCount: entries.length,
				toolCount: surface.tools.length,
				resourceCount: surface.resources.length,
				degraded: surface.degraded,
				slowestResolves: slowest,
			}),
		);
		// cold_rebuild = a full live fan-out from a true cold miss (L1+L2+L3 all
		// missed). Background revalidations (reason "revalidate") also run this
		// summary but emit `revalidated` instead, so they must not count as cold
		// misses — otherwise the cold-miss rate is inflated by SWR refreshes.
		if (reason === "cold") {
			emitAggregateCacheMetric(env, {
				cacheEvent: "cold_rebuild",
				appSlug: rootSlug,
				totalMs,
				appCount: entries.length,
				toolCount: surface.tools.length,
				degraded: surface.degraded,
			});
		}
	}
	return surface;
}
