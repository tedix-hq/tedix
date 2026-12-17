import type { DbQueryClient } from "@tedix/db/query-client";
import { listOsWorkApps } from "@tedix/db/queries/os-workspaces/work-apps";
import type { OsWorkspaceViewer } from "@tedix/db/queries/os-workspaces/workspaces";

type WorkApps = Awaited<ReturnType<typeof listOsWorkApps>>;
const listings = new Map<string, { expiresAt: number; rows: WorkApps }>();
const inFlight = new WeakMap<DbQueryClient, Map<string, Promise<WorkApps>>>();

/** Cache only read paths; installers need fresh revision pointers for their writes. */
export async function readWorkApps(
	db: DbQueryClient,
	organizationId: string,
	viewer: OsWorkspaceViewer,
	limit: number,
) {
	const boundedLimit = Math.min(Math.max(limit, 1), 201);
	const key = JSON.stringify([
		organizationId,
		[...new Set(viewer.userIds)].sort(),
		[...new Set(viewer.workspaceIds ?? [])].sort(),
	]);
	const now = Date.now();
	const cached = listings.get(key);
	if (cached && cached.expiresAt > now) {
		return cached.rows.slice(0, boundedLimit);
	}
	// Coalesce overlapping misses only within the same request-scoped db client.
	// Sharing an unsettled Promise across Workers requests fails under
	// handle_cross_request_promise_resolution when the first request is canceled.
	let scoped = inFlight.get(db);
	let pending = scoped?.get(key);
	if (!pending) {
		if (!scoped) {
			scoped = new Map();
			inFlight.set(db, scoped);
		}
		const requestInFlight = scoped;
		const settled = listOsWorkApps(db, organizationId, viewer, 201).then(
			(rows) => {
				const settledAt = Date.now();
				for (const [entryKey, value] of listings) {
					if (value.expiresAt <= settledAt) listings.delete(entryKey);
				}
				// Bound retained manifests to plain resolved rows, never Promises.
				if (listings.size >= 64 && !listings.has(key)) {
					listings.delete(listings.keys().next().value!);
				}
				listings.set(key, { expiresAt: settledAt + 60_000, rows });
				return rows;
			},
		);
		pending = settled.finally(() => {
			if (requestInFlight.get(key) === pending) requestInFlight.delete(key);
		});
		requestInFlight.set(key, pending);
	}
	return (await pending).slice(0, boundedLimit);
}
