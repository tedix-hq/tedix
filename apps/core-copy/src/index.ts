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
import { copyStatus, cronTick, resetCopy, startDelta } from "./copy.ts";
import type { CopyPorts } from "./copy-source.ts";
import { copyTable, verifyTable } from "./copy-table.ts";
import type { Env } from "./env.ts";
import { hyperdriveQuery } from "./hyperdrive-query.ts";
import { readLedgerRows } from "./ledger-rows.ts";
import { coreCopyPlan, planTable } from "./plan.ts";
import { replayChanges } from "./replay.ts";
import { manageCaptureTriggers, type CaptureResult } from "./capture.ts";
import { doCheckpointStore, ProgressStore } from "./store.ts";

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

function portsFor(env: Env): { ports: CopyPorts; end(): Promise<void> } {
	const { query, copyQuery, end } = hyperdriveQuery(
		env.HYPERDRIVE.connectionString,
	);
	// Reads go to any D1 replica, keeping the copy off the primary. Lag is
	// fine here: the final delta copy picks up later writes.
	const d1 = env.DB.withSession("first-unconstrained");
	return {
		ports: {
			readD1: async (sql, params) => {
				const result = await d1
					.prepare(sql)
					.bind(...params)
					.all();
				return result.results as Record<string, unknown>[];
			},
			query,
			copyQuery,
			store: new ProgressStore(doCheckpointStore(env.COPY_CHECKPOINTS, env)),
		},
		end,
	};
}

function jsonError(error: unknown): Response {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof RolloutError)
		return Response.json({ error: message }, { status: error.status });
	const status = /Unknown copy table|Unknown ledger table|No checkpoint/.test(
		message,
	)
		? 404
		: 500;
	return Response.json({ error: message }, { status });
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
			const { ports, end } = portsFor(env);
			try {
				return Response.json(await inspectSchemaRolloutLock(ports.query));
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
			const { ports, end } = portsFor(env);
			try {
				return Response.json(
					await releaseSchemaRolloutLock(ports.query, parsed),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/copy" && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const table = url.searchParams.get("table");
			if (!table)
				return Response.json(
					{ error: "table parameter required" },
					{ status: 400 },
				);
			const { ports, end } = portsFor(env);
			try {
				const positive = (name: string) => {
					const raw = url.searchParams.get(name);
					const value = raw === null ? undefined : Number(raw);
					return value !== undefined && Number.isInteger(value) && value > 0
						? value
						: undefined;
				};
				return Response.json(
					await copyTable(ports, table, {
						maxPages: positive("maxPages"),
						pageSize: positive("size"),
					}),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/verify" && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const table = url.searchParams.get("table");
			if (!table)
				return Response.json(
					{ error: "table parameter required" },
					{ status: 400 },
				);
			const { ports, end } = portsFor(env);
			try {
				const fromRaw = url.searchParams.get("fromPage");
				const from = fromRaw === null ? Number.NaN : Number(fromRaw);
				return Response.json(
					await verifyTable(ports, table, {
						fromPage: Number.isInteger(from) && from >= 0 ? from : undefined,
					}),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/ledger-rows" && request.method === "GET") {
			// Read-only: Postgres rows of one deletion ledger table, for the
			// switch's parity check and a rollback copy back to D1.
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const table = url.searchParams.get("table");
			if (!table)
				return Response.json(
					{ error: "table parameter required" },
					{ status: 400 },
				);
			let after: Record<string, unknown> | null = null;
			try {
				const raw = url.searchParams.get("after");
				after = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
			} catch {
				return Response.json(
					{ error: "after must be a JSON object" },
					{ status: 400 },
				);
			}
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			try {
				return Response.json(
					await readLedgerRows(query, table, {
						after,
						limit: Number(url.searchParams.get("limit") ?? "500") || 500,
					}),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/bench" && request.method === "POST") {
			// Read-only latency probe for the switch decision: typical product
			// reads against the Postgres copy through Hyperdrive, timed one by
			// one. Run many of these at once from outside to load-test.
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
			const timings: Record<string, number> = {};
			const time = async <T>(label: string, run: () => Promise<T>) => {
				const started = performance.now();
				const value = await run();
				timings[label] = Math.round(performance.now() - started);
				return value;
			};
			try {
				const orgs = await time("connect_and_orgs", () =>
					query(`SELECT id FROM organizations ORDER BY id LIMIT 20`, []),
				);
				const org = String(
					orgs.rows[Math.floor(Math.random() * orgs.rows.length)]?.id ?? "",
				);
				await time("org_by_pk", () =>
					query(`SELECT * FROM organizations WHERE id = $1`, [org]),
				);
				const items = await time("work_items_recent", () =>
					query(
						`SELECT id, title, disposition FROM work_items WHERE org_id = $1 ORDER BY created_at DESC LIMIT 50`,
						[org],
					),
				);
				const item = String(items.rows[0]?.id ?? "");
				await time("work_item_by_pk", () =>
					query(`SELECT * FROM work_items WHERE id = $1`, [item]),
				);
				await time("apps_by_org", () =>
					query(
						`SELECT id, slug FROM apps WHERE organization_id = $1 LIMIT 50`,
						[org],
					),
				);
				const limits = await query(
					`SELECT current_setting('max_connections')::int AS max_connections,
					        current_setting('superuser_reserved_connections')::int AS reserved,
					        (SELECT count(*)::int FROM pg_stat_activity) AS connections,
					        (SELECT count(*)::int FROM pg_stat_activity WHERE usename = current_user) AS ours`,
					[],
				);
				return Response.json({ ok: true, timings, limits: limits.rows[0] });
			} catch (error) {
				return Response.json(
					{
						ok: false,
						timings,
						error: error instanceof Error ? error.message : String(error),
					},
					{ status: 500 },
				);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/capture") {
			// Rollback change capture at the switch: POST {"action":"attach"|"detach"}
			// updates one table per transaction with a bounded lock_timeout;
			// GET counts triggers and captured rows.
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { ports, end } = portsFor(env);
			try {
				let result: CaptureResult | undefined;
				if (request.method === "POST") {
					const body = (await request.json().catch(() => ({}))) as {
						action?: string;
					};
					if (body.action !== "attach" && body.action !== "detach")
						return Response.json(
							{ error: 'action must be "attach" or "detach"' },
							{ status: 400 },
						);
					result = await manageCaptureTriggers(ports.query, body.action);
				}
				const triggers = await ports.query(
					`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'cutover_capture' AND NOT tgisinternal`,
					[],
				);
				const changes = await ports.query(
					`SELECT count(*)::int AS n FROM cutover_changes`,
					[],
				);
				return Response.json({
					...(result
						? {
								action: result.action,
								updated: result.updated,
								retries: result.retries,
							}
						: {}),
					triggers: Number(triggers.rows[0]?.n ?? 0),
					changes: Number(changes.rows[0]?.n ?? 0),
				});
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/replay" && request.method === "POST") {
			// Rollback only: writes Postgres changes captured after the switch back
			// into D1. ?dryRun=1 builds the statements without writing.
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { ports, end } = portsFor(env);
			try {
				const limit = Number(url.searchParams.get("limit") ?? "200");
				return Response.json(
					await replayChanges(
						{
							query: ports.query,
							store: ports.store,
							writeD1: async (statements) => {
								await env.DB.batch(
									statements.map((s) =>
										env.DB.prepare(s.sql).bind(...s.params),
									),
								);
							},
						},
						{
							limit: Number.isInteger(limit) ? limit : 200,
							dryRun: url.searchParams.get("dryRun") === "1",
						},
					),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/delta") {
			// POST starts the final delta (during the write freeze); GET reports it.
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { ports, end } = portsFor(env);
			try {
				if (request.method === "POST") {
					const body = (await request.json().catch(() => ({}))) as {
						since?: string;
						recentSince?: string;
					};
					if (
						!body.since ||
						!body.recentSince ||
						Number.isNaN(Date.parse(body.since)) ||
						Number.isNaN(Date.parse(body.recentSince))
					)
						return Response.json(
							{ error: "since and recentSince must be ISO times" },
							{ status: 400 },
						);
					await startDelta(ports, {
						since: body.since,
						recentSince: body.recentSince,
					});
				}
				const tables = [];
				for (const entry of coreCopyPlan()) {
					const p = await ports.store.deltaProgress(entry.table);
					if (p)
						tables.push({
							table: p.table,
							status: p.status,
							phase: `${p.phase}/${p.phases.length}`,
							kinds: p.phases.map((x) => x.kind).join(","),
							pages: p.pages,
							...(p.lastError ? { lastError: p.lastError } : {}),
						});
				}
				return Response.json({
					run: await ports.store.deltaRun(),
					mode: (await ports.store.runState()).mode,
					tables,
				});
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/insert-only") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { ports, end } = portsFor(env);
			try {
				if (request.method === "POST") {
					const body = (await request.json().catch(() => ({}))) as {
						tables?: unknown;
					};
					const tables = body.tables;
					const valid =
						tables === null ||
						tables === "all" ||
						(Array.isArray(tables) &&
							tables.every((t) => typeof t === "string" && planTable(t)));
					if (!valid)
						return Response.json(
							{ error: 'tables must be "all", a list of plan tables, or null' },
							{ status: 400 },
						);
					await ports.store.setInsertOnly(tables as "all" | string[] | null);
				}
				return Response.json({
					insertOnly: await ports.store.insertOnlySetting(),
				});
			} finally {
				await end();
			}
		}
		if (url.pathname === "/reset" && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const body = (await request.json().catch(() => ({}))) as {
				confirm?: string;
			};
			if (body.confirm !== "truncate-core-copy")
				return Response.json(
					{ error: 'confirm must be "truncate-core-copy"' },
					{ status: 400 },
				);
			const { ports, end } = portsFor(env);
			try {
				return Response.json(await resetCopy(ports));
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/repair-json-strings" && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { ports, end } = portsFor(env);
			try {
				return Response.json(
					await repairJsonStrings(ports.query, {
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
			const { ports, end } = portsFor(env);
			try {
				return Response.json(await inspectPendingMigrations(ports.query));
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
			const { ports, end } = portsFor(env);
			try {
				return Response.json(
					await syncIdentitySequences(
						ports.query,
						url.searchParams.get("dryRun") === "1",
					),
				);
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/status" && request.method === "GET") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { ports, end } = portsFor(env);
			try {
				return Response.json(await copyStatus(ports));
			} catch (error) {
				return jsonError(error);
			} finally {
				await end();
			}
		}
		if (url.pathname === "/run" && request.method === "POST") {
			const denied = await requireAdmin(request, env);
			if (denied) return denied;
			const { ports, end } = portsFor(env);
			try {
				const body = (await request.json().catch(() => ({}))) as {
					action?: string;
				};
				const now = new Date().toISOString();
				const store = ports.store;
				if (body.action === "start") {
					await store.setRunState({ mode: "running", updatedAt: now });
				} else if (body.action === "resume") {
					await store.setRunState({ mode: "running", updatedAt: now });
				} else if (body.action === "stop") {
					await store.setRunState({ mode: "idle", updatedAt: now });
				} else {
					return Response.json(
						{ error: "action must be start, resume or stop" },
						{ status: 400 },
					);
				}
				return Response.json(await store.runState());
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

	async scheduled(
		_event: ScheduledEvent,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		ctx.waitUntil(
			(async () => {
				const { ports, end } = portsFor(env);
				try {
					await cronTick(ports, () => portsFor(env));
				} finally {
					await end();
				}
			})(),
		);
	},
};
