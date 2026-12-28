import { publishBillingPlans } from "./billing-plans.ts";
import { handleShipLock, shipLockAction } from "./ship-lock.ts";
import { inspectPendingMigrations } from "./inspect-migrations.ts";
import {
	inspectSchemaRolloutLock,
	parseSchemaLockReleaseBody,
	releaseSchemaRolloutLock,
	type SchemaLockReleaseOptions,
} from "../../../scripts/db/pg-migrations/lock.ts";
import { RolloutError } from "../../../scripts/db/pg-migrations/errors.ts";
import {
	parseSchemaRequestBody,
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
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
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
				return Response.json({
					...result,
					deployedSha: env.GIT_SHA,
				});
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
};
