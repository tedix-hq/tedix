import { publishBillingPlans } from "./billing-plans.ts";
import { handleShipLock, shipLockAction } from "./ship-lock.ts";
import { syncIdentitySequences } from "./identities.ts";
import { repairJsonStrings } from "./repair-json.ts";
import { inspectPendingMigrations } from "./inspect-migrations.ts";
import { commitmentPreflight } from "./commitment-preflight.ts";
import {
	readRestoreUniquesReceipt,
	recordRestoreUniquesNotice,
} from "./migration-receipt.ts";
import { backfillMemoryRecallVector } from "./memory-recall-backfill.ts";
import {
	inspectSchemaRolloutLock,
	parseSchemaLockReleaseBody,
	releaseSchemaRolloutLock,
	type SchemaLockReleaseOptions,
} from "../../../scripts/db/pg-migrations/lock.ts";
import { RolloutError } from "../../../scripts/db/pg-migrations/errors.ts";
import {
	parseSchemaRequestBody,
	RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
	type SchemaRequestOptions,
} from "./schema-rollout.ts";
import {
	extractBearerToken,
	secureEqual,
} from "@tedix/worker-kit/request-auth";
import { applySchema } from "./schema-apply.ts";
import type { Env } from "./env.ts";
import { hyperdriveQuery } from "./hyperdrive-query.ts";

export { CheckpointDO } from "./checkpoint-do.ts";

/**
 * Shared-secret gate for every admin route. Returns the refusal Response, or
 * null when the request carries CORE_COPY_ADMIN_TOKEN.
 */
async function requireAdmin(
	request: Request,
	env: Env,
): Promise<Response | null> {
	const token = env.CORE_COPY_ADMIN_TOKEN;
	if (!token)
		return Response.json(
			{ error: "CORE_COPY_ADMIN_TOKEN is not configured" },
			{ status: 503 },
		);
	const header = request.headers.get("x-tedix-core-copy-token");
	const bearer = extractBearerToken(request.headers.get("authorization"));
	if ((await secureEqual(header, token)) || (await secureEqual(bearer, token)))
		return null;
	return Response.json({ error: "unauthorized" }, { status: 401 });
}

function jsonError(error: unknown): Response {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof RolloutError)
		return Response.json({ error: message }, { status: error.status });
	return Response.json({ error: message }, { status: 500 });
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const action = shipLockAction(url.pathname);
		if (action && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			return denied ?? handleShipLock(action, request, env);
		}
		if (url.pathname === "/billing-plans" && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			return denied ?? publishBillingPlans(request, env);
		}
		if (url.pathname === "/schema" && request.method === "POST") {
			// An optional {"only": [migration names]} body takes the guarded
			// additive rollout; an absent body applies non-deferred pending
			// migrations; {"allowDeferred": [...]} explicitly authorizes held
			// bundled migrations; {"deferredOnly": [...]} applies exactly those
			// deferred migrations when nothing else is pending.
			// {"regularOnly": true} applies every pending non-deferred migration and
			// leaves deferred ones pending (reported as deferredPending). Any
			// malformed or invalid body fails closed.
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			let parsed: SchemaRequestOptions;
			try {
				parsed = parseSchemaRequestBody(await request.text());
			} catch (error) {
				return jsonError(error);
			}
			const counts = {};
			const { query, end } = hyperdriveQuery(
				env.HYPERDRIVE.connectionString,
				(notice) => {
					console.log(notice);
					if (notice.message)
						recordRestoreUniquesNotice(counts, notice.message);
				},
			);
			try {
				const result = await applySchema(
					query,
					parsed.mode === "scoped"
						? { only: parsed.only }
						: parsed.allowDeferred
							? { allowDeferred: parsed.allowDeferred }
							: parsed.deferredOnly
								? { deferredOnly: parsed.deferredOnly }
								: parsed.regularOnly
									? { regularOnly: true }
									: {},
				);
				const receipt = result.applied.includes(
					RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
				)
					? await readRestoreUniquesReceipt(query, counts)
					: undefined;
				return Response.json({
					...result,
					deployedSha: env.GIT_SHA,
					receipt,
				});
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (
			url.pathname === "/backfill/memory-recall-vector" &&
			request.method === "POST"
		) {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const after = url.searchParams.get("after");
			const limit = Number(url.searchParams.get("limit") ?? "250");
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			try {
				return Response.json(
					await backfillMemoryRecallVector(query, limit, after),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/schema/lock" && request.method === "GET") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			try {
				return Response.json(await inspectSchemaRolloutLock(query));
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/schema/lock/release" && request.method === "POST") {
			// Explicit owner recovery for a stuck schema lock after verified
			// quiescence. Requires {"ownerId": "...", "verifiedQuiescent": true}.
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			let parsed: SchemaLockReleaseOptions;
			try {
				parsed = parseSchemaLockReleaseBody(await request.text());
			} catch (error) {
				return jsonError(error);
			}
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			try {
				return Response.json(await releaseSchemaRolloutLock(query, parsed));
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/repair-json-strings" && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			try {
				return Response.json(
					await repairJsonStrings(query, {
						dryRun: url.searchParams.get("dryRun") === "1",
						table: url.searchParams.get("table") ?? undefined,
					}),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (
			url.pathname === "/inspect-migrations/commitment-wakes" &&
			request.method === "GET"
		) {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			if (url.search)
				return Response.json(
					{ error: "No parameters accepted" },
					{ status: 400 },
				);
			try {
				const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
				try {
					return Response.json(await commitmentPreflight(query), {
						headers: { "Cache-Control": "no-store" },
					});
				} finally {
					await end();
				}
			} catch {
				return Response.json(
					{ error: "Preflight unavailable" },
					{ status: 503 },
				);
			}
		}
		if (url.pathname === "/inspect-migrations" && request.method === "GET") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			try {
				return Response.json(await inspectPendingMigrations(query));
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (
			url.pathname === "/schema/receipts/restore-task-and-catalog-uniques" &&
			request.method === "GET"
		) {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			try {
				return Response.json(await readRestoreUniquesReceipt(query));
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/sync-identities" && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			try {
				return Response.json(
					await syncIdentitySequences(
						query,
						url.searchParams.get("dryRun") === "1",
					),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		// authz: public liveness probe for deploy verification; exposes no data.
		if (url.pathname === "/healthz" && request.method === "GET") {
			return Response.json({
				ok: true,
				service: "core-copy",
				deployedSha: env.GIT_SHA,
			});
		}
		return Response.json({ error: "not found" }, { status: 404 });
	},

	// `cf deploy` leaves a live schedule in place when the config names none, so
	// an installation that still has one calls this until it is cleared.
	async scheduled(): Promise<void> {},
};
