import {
	McpNativeBootstrapSchema,
	McpNativeDescriptorSchema,
} from "@tedix/api-contract/schemas/mcp-native-transport";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import * as z from "zod";
import { cliTrafficComponent } from "./gateway-traffic";
import { NATIVE_DESCRIPTOR_CACHE_TTL_MS } from "./native-bootstrap-cache";
import { retryRead } from "./read-retry";
import type { NativeToolContext } from "./work";
import { catalogRowRefusal } from "./work-native-errors";

/** A native command owns one deadline and a snapshot of the selected context. */
interface NativeCommand {
	protocolSequence: object;
	deadlineAt: number;
	callDeadlineAt?: number;
	/** How long a resolved callable is reused; defaults to the descriptor TTL. */
	resolutionTtlMs?: number;
	context?: z.infer<typeof McpNativeBootstrapSchema>;
	/** The bootstrap came from the local cache, not this command's get_info. */
	contextFromCache?: boolean;
	/** Native tool names recorded with the cached bootstrap. */
	tools?: Record<string, string>;
}
export const nativeCommands = new WeakMap<NativeToolContext, NativeCommand>();
const WORK_RESPONSE_BYTES = 4 * 1024 * 1024;

export function nativeOptions(ctx: NativeToolContext) {
	const state = nativeCommands.get(ctx);
	if (!state) throw new Error("Work native command context is missing");
	ctx.signal?.throwIfAborted();
	if (Date.now() >= (state.callDeadlineAt ?? state.deadlineAt))
		throw new Error("Work native command deadline exceeded");
	return {
		retryable: false,
		protocolSequence: state.protocolSequence,
		deadlineAt: state.callDeadlineAt ?? state.deadlineAt,
		maxResponseBytes: WORK_RESPONSE_BYTES,
		...(ctx.signal ? { signal: ctx.signal } : {}),
	};
}

function usableDescriptor(value: unknown) {
	const descriptor = McpNativeDescriptorSchema.parse(value);
	const freshness = descriptor.schemaFreshness;
	if (
		!descriptor.eligible ||
		!descriptor.authorized ||
		!freshness.source ||
		!freshness.sourceRef ||
		!freshness.sourceHash ||
		!freshness.syncedAt ||
		!Number.isFinite(Date.parse(freshness.syncedAt))
	)
		throw new Error(
			"Work native descriptor is denied, ineligible or has no current schema provenance",
		);
	return descriptor;
}

function bootstrapCacheKey(ctx: NativeToolContext): string | undefined {
	if (!ctx.bootstrapCache || !ctx.mcpUrl) return undefined;
	return [
		ctx.mcpUrl,
		ctx.nativeCacheScope ?? ctx.workspace,
		ctx.organizationId ?? "",
	].join("|");
}

/** Validate a gateway bootstrap answer, fresh or cached, for this command. */
function checkedBootstrap(
	ctx: NativeToolContext,
	info: Record<string, unknown>,
) {
	const bootstrap = McpNativeBootstrapSchema.parse({
		nativeContext: info.nativeContext,
		nativeCatalog: info.nativeCatalog,
	});
	const gatewayOrg = bootstrap.nativeContext?.organizationId;
	if (!bootstrap.nativeContext || bootstrap.nativeCatalog.status !== "usable")
		throw new Error(
			`Work native catalog unavailable for organization ${gatewayOrg ?? "(unidentified)"}: the gateway for workspace ${ctx.workspace} does not expose authorized catalog search/describe routes, which the CLI needs to resolve Work tools such as list_work_item_cli_rows. Configure authorized native routes for this credential. No Code Mode fallback is available.`,
		);
	if (ctx.organizationId !== undefined && gatewayOrg !== ctx.organizationId)
		throw new Error(
			`Work native gateway organization mismatch: workspace ${ctx.workspace} expects organization ${ctx.organizationId}, but the gateway answered for ${gatewayOrg}. Run \`tedix login --workspace ${ctx.workspace}\` against the matching gateway.`,
		);
	if (
		usableDescriptor(bootstrap.nativeCatalog.search).endpoint !==
			"catalog/search" ||
		usableDescriptor(bootstrap.nativeCatalog.describe).endpoint !==
			"catalog/describe"
	)
		throw new Error("Native catalog endpoint mismatch");
	return bootstrap;
}

export async function nativeBootstrap(ctx: NativeToolContext) {
	const state = nativeCommands.get(ctx)!;
	if (state.context) return state.context;
	if (!ctx.mcpUrl)
		throw new Error("Work native transport requires the selected gateway");
	const key = bootstrapCacheKey(ctx);
	const cached = key ? ctx.bootstrapCache!.read(key) : undefined;
	if (cached) {
		try {
			state.context = checkedBootstrap(ctx, cached.bootstrap);
			state.contextFromCache = true;
			state.tools = cached.tools;
			return state.context;
		} catch {
			ctx.bootstrapCache!.forget(key!);
		}
	}
	const info = await ctx.client.callTool("get_info", {}, nativeOptions(ctx));
	if (!isRecord(info)) throw new Error("Malformed native gateway bootstrap");
	state.context = checkedBootstrap(ctx, info);
	state.contextFromCache = false;
	state.tools = {};
	if (key)
		ctx.bootstrapCache!.write(key, {
			bootstrap: {
				nativeContext: info.nativeContext,
				nativeCatalog: info.nativeCatalog,
			},
			tools: {},
		});
	return state.context;
}

/** Remember the native tool a callable resolved to, beside the cached bootstrap. */
export function recordNativeTool(
	ctx: NativeToolContext,
	callable: string,
	name: string,
) {
	const state = nativeCommands.get(ctx)!;
	const key = bootstrapCacheKey(ctx);
	if (!key || !state.context || state.tools?.[callable] === name) return;
	state.tools = { ...state.tools, [callable]: name };
	const cached = ctx.bootstrapCache!.read(key);
	if (cached)
		ctx.bootstrapCache!.write(key, {
			...cached,
			tools: { ...cached.tools, ...state.tools },
		});
}

/** Drop a cached bootstrap that failed to resolve; the next read fetches it fresh. */
function forgetCachedBootstrap(ctx: NativeToolContext): boolean {
	const state = nativeCommands.get(ctx)!;
	const key = bootstrapCacheKey(ctx);
	if (!state.contextFromCache || !key) return false;
	ctx.bootstrapCache!.forget(key);
	state.context = undefined;
	state.contextFromCache = false;
	state.tools = {};
	return true;
}

export function invalidateNativeResolution(
	ctx: NativeToolContext,
	callable: string,
) {
	const key = bootstrapCacheKey(ctx);
	const entry = key ? ctx.bootstrapCache!.read(key) : undefined;
	if (!key || !entry) return;
	const resolutions = { ...entry.resolutions };
	delete resolutions[callable];
	ctx.bootstrapCache!.write(key, { ...entry, resolutions });
}

/** Resolve an exact configured callable; the catalog's native name is the wire identity. */
export async function resolveNativeTool(
	ctx: NativeToolContext,
	callable: string,
	expectedEndpoint: string,
) {
	const state = nativeCommands.get(ctx)!;
	const dot = callable.indexOf(".");
	const resolve = async () => {
		const bootstrap = await nativeBootstrap(ctx);
		const key = bootstrapCacheKey(ctx);
		const entry = key ? ctx.bootstrapCache!.read(key) : undefined;
		const cached = entry?.resolutions?.[callable];
		const catalogHash = cached
			? JSON.stringify(bootstrap.nativeCatalog)
			: undefined;
		const cachedResolution =
			!!cached &&
			cached.catalogHash === catalogHash &&
			cached.at <= Date.now() &&
			Date.now() - cached.at <
				(state.resolutionTtlMs ?? NATIVE_DESCRIPTOR_CACHE_TTL_MS);
		const search = usableDescriptor(bootstrap.nativeCatalog.search);
		const describe = usableDescriptor(bootstrap.nativeCatalog.describe);
		// Check the deadline before starting either read. If a second
		// nativeOptions() throws while building the array, Promise.all never
		// observes the first call's rejection and the worker can exit.
		const catalogOptions = nativeOptions(ctx);
		const [result, detail] = cachedResolution
			? [{ results: [cached!.row] }, cached!.detail]
			: await Promise.all([
					ctx.client.callTool(
						search.name,
						{
							query: callable.slice(dot + 1),
							namespace: callable.slice(0, dot),
							limit: 100,
							includeOutputSchema: true,
						},
						catalogOptions,
					),
					ctx.client.callTool(describe.name, { callable }, catalogOptions),
				]);
		if (!isRecord(result) || !Array.isArray(result.results))
			throw new Error("Malformed native Work catalog search");
		const matches = result.results.filter(
			(row: unknown) => isRecord(row) && row.callable === callable,
		);
		if (matches.length !== 1)
			throw new Error(
				`Native Work callable ${callable} is absent or ambiguous`,
			);
		const row = matches[0];
		if (!isRecord(row) || row.authorized !== true)
			throw new Error(catalogRowRefusal(ctx.workspace, callable, row));
		const selected = usableDescriptor(row.native);
		if (selected.endpoint !== expectedEndpoint)
			throw new Error("Native Work endpoint mismatch");
		if (
			!isRecord(detail) ||
			detail.callable !== callable ||
			detail.authorized !== true
		)
			throw new Error("Native Work catalog description mismatch");
		const descriptor = usableDescriptor(detail.native);
		if (JSON.stringify(selected) !== JSON.stringify(descriptor))
			throw new Error("Native Work descriptor changed during resolution");
		if (
			!isRecord(detail.schemaFreshness) ||
			detail.schemaFreshness.source !== descriptor.schemaFreshness.source ||
			detail.schemaFreshness.sourceHash !==
				descriptor.schemaFreshness.sourceHash ||
			detail.schemaFreshness.sourceRef !==
				descriptor.schemaFreshness.sourceRef ||
			detail.schemaFreshness.syncedAt !== descriptor.schemaFreshness.syncedAt
		)
			throw new Error("Native Work described schema provenance mismatch");
		const toolUpdatedAt = detail.schemaFreshness.toolUpdatedAt;
		// The API deploys ahead of CLI releases, so the live schemas decide what
		// a call looks like; the contract bundled with this CLI does not. A row
		// saved after its schema sync (updatedAt also moves for metadata) is
		// trusted only when its schema is generated from the endpoint it calls.
		if (
			typeof toolUpdatedAt === "string" &&
			(!Number.isFinite(Date.parse(toolUpdatedAt)) ||
				(Date.parse(toolUpdatedAt) >
					Date.parse(descriptor.schemaFreshness.syncedAt!) &&
					(descriptor.schemaFreshness.source !== "orpc" ||
						descriptor.schemaFreshness.sourceRef !== descriptor.endpoint)))
		)
			throw new Error(
				`Native Work schema provenance for ${callable} cannot be verified: the tool changed after its schema sync and is not generated from ${descriptor.endpoint}`,
			);
		if (!isRecord(detail.parameters))
			throw new Error("Native Work schema is absent");
		// Prove the output schema is supported before invoking a mutation.
		if (!isRecord(row.outputSchema))
			throw new Error("Native Work output schema is absent");
		z.fromJSONSchema(row.outputSchema);
		if (!cachedResolution && key && entry) {
			// Other commands may have resolved another callable during our reads.
			const latest = ctx.bootstrapCache!.read(key);
			const current =
				latest &&
				JSON.stringify(latest.bootstrap) === JSON.stringify(entry.bootstrap)
					? latest
					: entry;
			ctx.bootstrapCache!.write(key, {
				...current,
				resolutions: {
					...current.resolutions,
					[callable]: {
						at: Date.now(),
						catalogHash: catalogHash ?? JSON.stringify(bootstrap.nativeCatalog),
						row,
						detail,
					},
				},
			});
		}
		return {
			descriptor,
			detail: {
				...detail,
				parameters: detail.parameters,
				outputSchema: row.outputSchema,
			},
		};
	};
	const resolveFresh = async () => {
		try {
			return await resolve();
		} catch (error) {
			// Cache repair shares the current read slice and command deadline.
			if (Date.now() >= (state.callDeadlineAt ?? state.deadlineAt)) throw error;
			if (!forgetCachedBootstrap(ctx)) throw error;
			return resolve();
		}
	};
	if (expectedEndpoint !== "workItems/startAttempt") return resolveFresh();
	const deadlineAt = state.callDeadlineAt ?? state.deadlineAt;
	const budgetMs = Math.max(1, deadlineAt - Date.now());
	try {
		return await retryRead(
			async (timeoutMs) => {
				state.callDeadlineAt = Math.min(deadlineAt, Date.now() + timeoutMs);
				return resolveFresh();
			},
			{
				operation: "work.claim-discovery",
				log: cliTrafficComponent() === "cli" ? () => {} : undefined,
				budgetMs,
				attemptMs: Math.min(20_000, budgetMs / 3),
				signal: ctx.signal,
				// Each slice is capped at the command deadline.
				deadlineRetry: false,
			},
		);
	} finally {
		state.callDeadlineAt = deadlineAt;
	}
}
