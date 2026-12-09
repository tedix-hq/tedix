import { listTediRoster } from "@tedix/db/queries/tedis";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { DbClient } from "@tedix/db/client";
import { getRuntimeProfileById } from "@tedix/db/queries/control-plane/definitions";
import { getPublishedModelCatalog } from "@tedix/db/queries/model-catalog";
import { tediPrimaryModel } from "../../../lib/tedi-model-overrides";
import {
	AUTHZ,
	authedTedisOs,
	createError,
	ErrorCodes,
	fetchLiveTediRuntime,
	requireOrganizationId,
	requireTediAccess,
	toTediDto,
} from "./helpers";

// =============================================================================
// CRUD procedures
// =============================================================================

async function readPrimaryModels(db: DbClient, tedis: Tedi[]) {
	const profileIds = new Set(
		tedis.flatMap((tedi) =>
			tedi.runtimeProfileId ? [tedi.runtimeProfileId] : [],
		),
	);
	const [catalog, profiles] = await Promise.all([
		getPublishedModelCatalog(db),
		Promise.all(
			[...profileIds].map(
				async (id) => [id, await getRuntimeProfileById(db, id)] as const,
			),
		).then((rows) => new Map(rows)),
	]);
	return tedis.map((tedi) => {
		const profile = tedi.runtimeProfileId
			? profiles.get(tedi.runtimeProfileId)
			: null;
		const model = tediPrimaryModel(tedi, profile ?? null, catalog.entries);
		return model ? { ref: model.ref, label: model.label } : null;
	});
}

export const listTedis = authedTedisOs.list
	.use(AUTHZ.tedisAppsRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrganizationId(context);
		const {
			limit = 20,
			offset = 0,
			includeRetired = false,
			search,
			status,
			includePrimaryModel = false,
		} = input || {};

		// Disjoint by design: the default view is the org's operating workers, and
		// `includeRetired` is the recovery/audit view of workers that were retired
		// (soft-deleted) with their cognitive state intact. Merging them would make
		// a retired worker look live in every list that does not read `retiredAt`.
		const { data: paged, total } = await listTediRoster(context.db, {
			organizationId: orgId,
			limit,
			offset,
			includeRetired,
			search: search?.trim(),
			status,
		});

		// Use D1-cached status columns (written by heartbeat cron) instead of
		// probing each tedi's live runtime — avoids N sequential HTTP calls that
		// timeout when containers are sleeping. Live probing is done in getTedi.
		const primaryModels =
			includePrimaryModel && paged.length > 0
				? await readPrimaryModels(context.db, paged)
				: undefined;
		const enriched = paged.map((t, index) =>
			toTediDto(t, {
				env: context.env,
				overrides: primaryModels
					? { primaryModel: primaryModels[index] }
					: undefined,
			}),
		);

		return {
			data: enriched,
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + limit < total,
			},
		};
	});

export const getTedi = authedTedisOs.get
	.use(AUTHZ.tedisAppsRead)
	.handler(async ({ input, context }) => {
		const tedi = await requireTediAccess(context, input.tediId);

		const [liveRuntime, [primaryModel]] = await Promise.all([
			fetchLiveTediRuntime(tedi, context.env),
			readPrimaryModels(context.db, [tedi]),
		]);

		return toTediDto(tedi, {
			env: context.env,
			overrides: { primaryModel },
			liveRuntime: liveRuntime
				? {
						runtimeStatus: liveRuntime.normalizedRuntimeStatus,
						lastSeenAt: liveRuntime.lastSeenAt,
					}
				: undefined,
		});
	});

// =============================================================================
// process logs
// =============================================================================

export const getLogsProcedure = authedTedisOs.getLogs
	.use(AUTHZ.tedisAppsRead)
	.handler(async ({ input, context }) => {
		await requireTediAccess(context, input.tediId);
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Container process logs have been removed. Use Agent-runtime status, runtime events, or workstation diagnostics instead.",
		);
	});
