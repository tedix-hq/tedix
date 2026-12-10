/**
 * Fleet-scoped `POST /__internal/legacy-census`.
 *
 * Takes one page of AgentTediDO object ids (from the Cloudflare namespace
 * inventory, so orphaned objects whose name is their id are included) and
 * returns aggregate legacy-census counts for that page. Each object is reached
 * by id and read through its synchronous `legacyCensus()` RPC, which starts no
 * runtime code (legacy-census.ts). The response carries counts only: no object
 * ids, session keys or payloads.
 *
 * Mounted before tedi resolution: the page is a set of objects, not a tedi.
 * The caller must arrive over a service binding; index.ts owns that check.
 */

import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import {
	aggregateLegacyCensus,
	LEGACY_CENSUS_PREDICATES,
	type LegacyObjectCensus,
} from "./legacy-census";

export const LEGACY_CENSUS_PATH = "/__internal/legacy-census";
export const LEGACY_CENSUS_MAX_IDS = 100;
const OBJECT_TIMEOUT_MS = 25_000;
const CONCURRENCY = 8;
const OBJECT_ID = /^[0-9a-f]{64}$/;

type CensusStub = { legacyCensus(): Promise<LegacyObjectCensus> };

function isObjectCensus(value: unknown): value is LegacyObjectCensus {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	const predicates = v.predicates as Record<string, unknown> | undefined;
	return (
		(v.receiver === "agent" || v.receiver === "inert") &&
		typeof v.lifecycleStarted === "boolean" &&
		(v.legacyFacetWakeRowCount === null ||
			Number.isSafeInteger(v.legacyFacetWakeRowCount)) &&
		!!predicates &&
		typeof predicates === "object" &&
		Object.entries(predicates).every(
			([name, flag]) =>
				(LEGACY_CENSUS_PREDICATES as readonly string[]).includes(name) &&
				typeof flag === "boolean",
		) &&
		Array.isArray(v.unreadable) &&
		v.unreadable.every((name) =>
			(LEGACY_CENSUS_PREDICATES as readonly string[]).includes(name as string),
		) &&
		Number.isSafeInteger(v.facetsInspected) &&
		Number.isSafeInteger(v.facetsUnreadable)
	);
}

async function censusOne(
	namespace: DurableObjectNamespace,
	id: DurableObjectId,
): Promise<LegacyObjectCensus | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const stub = namespace.get(id) as unknown as CensusStub;
		const result = await Promise.race([
			stub.legacyCensus(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("census timeout")),
					OBJECT_TIMEOUT_MS,
				);
			}),
		]);
		return isObjectCensus(result) ? result : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

export async function handleLegacyCensus(
	request: Request,
	env: Cloudflare.Env,
): Promise<Response> {
	if (request.method !== "POST")
		return new Response("Method Not Allowed", { status: 405 });
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "invalid_json" }, { status: 400 });
	}
	const objectIds = (body as { objectIds?: unknown } | null)?.objectIds;
	if (
		!Array.isArray(objectIds) ||
		objectIds.length === 0 ||
		objectIds.length > LEGACY_CENSUS_MAX_IDS ||
		!objectIds.every((id) => typeof id === "string") ||
		new Set(objectIds).size !== objectIds.length
	)
		return Response.json(
			{
				error: "invalid_object_ids",
				message: `objectIds must be 1-${LEGACY_CENSUS_MAX_IDS} distinct strings`,
			},
			{ status: 400 },
		);
	const binding = env.TEDI_AGENT as unknown as DurableObjectNamespace;
	const namespace = durableObjectNamespace(binding, env);
	const ids: DurableObjectId[] = [];
	let invalidIds = 0;
	for (const raw of objectIds as string[]) {
		try {
			if (!OBJECT_ID.test(raw)) throw new Error("malformed");
			ids.push(durableObjectIdFromString(binding, env, raw));
		} catch {
			// Not an id of this namespace: counted, never woken.
			invalidIds += 1;
		}
	}
	const results: Array<LegacyObjectCensus | null> = [];
	for (let i = 0; i < ids.length; i += CONCURRENCY) {
		results.push(
			...(await Promise.all(
				ids.slice(i, i + CONCURRENCY).map((id) => censusOne(namespace, id)),
			)),
		);
	}
	return Response.json({
		ok: true,
		deployedSha: String(env.GIT_SHA || "unknown"),
		checkedAt: new Date().toISOString(),
		page: aggregateLegacyCensus(objectIds.length, invalidIds, results),
	});
}
