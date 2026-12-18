import { memoryDiagnostics } from "./runtime-diagnostics";
import {
	parseDequeueBody,
	type QueueRow,
	summarizeQueue,
} from "./admin-agent-diag";
import { agentMemoryProfileName } from "@tedix/api-contract/utils/agent-memory";
import { TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION } from "./artifacts-contract";
import { OBJECT_STORE_PREFIX } from "./object-store-tools";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function inspectAgent(
	host: Pick<
		RuntimeRequestHost,
		| "eventOutbox"
		| "getSqlRunner"
		| "listSchedules"
		| "getCrystallizationStore"
		| "activeTurnBinding"
		| "ctx"
		| "ensureDirectivesLoaded"
		| "state"
		| "name"
		| "env"
		| "sessionRepo"
		| "compiledDirectives"
		| "directivesLoaded"
		| "r2SqlEnv"
	>,
	request: Request,
	url: URL,
): Promise<Response> {
	const runIds = url.searchParams.getAll("runId");
	if (runIds.length > 0) {
		if (request.method !== "GET")
			return new Response("Method Not Allowed", { status: 405 });
		// Exact-run diagnostic only. Do not offer a broad outbox inventory or
		// return payloads, event IDs, or delivery errors containing secrets.
		if (
			runIds.length !== 1 ||
			!runIds[0] ||
			runIds[0].length > 512 ||
			runIds[0] !== runIds[0].trim()
		)
			return Response.json({ error: "Invalid runId" }, { status: 400 });
		try {
			return Response.json({
				ok: true,
				outbox: await host.eventOutbox.inspectRun(runIds[0]),
			});
		} catch {
			return Response.json(
				{ error: "Outbox diagnostic unavailable" },
				{ status: 503 },
			);
		}
	}
	// Queue depth + recent queued callback names, read straight from the
	// SDK-owned Lifecycle job queue (no public count API exists). Since
	// agents 0.24.0 a queue item is a `cf_agents_jobs` row owned by the
	// "queue" capability, whose `fn` is the callback name.
	let queue: ReturnType<typeof summarizeQueue> = {
		depth: 0,
		recent: [],
	};
	let queueError: string | undefined;
	try {
		const rows = host.getSqlRunner().sql`
					SELECT id, fn AS callback, created_at
					FROM cf_agents_jobs WHERE capability = 'queue'
				` as unknown as QueueRow[];
		queue = summarizeQueue(rows);
	} catch (err) {
		queueError = err instanceof Error ? err.message : String(err);
	}

	// Scheduled tasks use the asynchronous public SDK API, which also
	// supports routed facets. Report read errors in the diagnostic response.
	let schedules: Array<{ id: string; callback: string; type: string }> = [];
	let scheduleError: string | undefined;
	try {
		const list = await host.listSchedules();
		schedules = list.map((s) => ({
			id: s.id,
			callback: s.callback,
			type: s.type,
		}));
	} catch (err) {
		scheduleError = err instanceof Error ? err.message : String(err);
	}

	// Crystallization buffer row count — reuse the store (its reader
	// ensures the table exists, so this is safe on a fresh DO).
	let crystallizationBufferRows = 0;
	let crystallizationError: string | undefined;
	try {
		crystallizationBufferRows = host
			.getCrystallizationStore()
			.loadBufferedObservations().length;
	} catch (err) {
		crystallizationError = err instanceof Error ? err.message : String(err);
	}

	// T1.4: surface the CURRENT active run's attempt marker (if any) so a
	// liveness reader (getTediRuntimeStatus → livenessVerdict) can tell a
	// healthy long synthesis from a frozen DO. agent-diag has no runId
	// param, so we expose the marker for `this.activeTurnBinding?.runId`.
	let attempt: unknown = null;
	const activeRunId = host.activeTurnBinding?.runId ?? null;
	if (activeRunId) {
		attempt =
			(await host.ctx.storage
				.get(`run:attempt:${activeRunId}`)
				.catch(() => null)) ?? null;
	}

	await host.ensureDirectivesLoaded();
	const memory = await memoryDiagnostics(host);
	return Response.json({
		ok: true,
		memory,
		slug: host.state.slug || host.name || null,
		tediId: host.state.tediId ?? null,
		attempt,
		queue: {
			depth: queue.depth,
			recent: queue.recent,
			...(queueError ? { error: queueError } : {}),
		},
		schedules: {
			count: schedules.length,
			items: schedules,
			...(scheduleError ? { error: scheduleError } : {}),
		},
		state: {
			recentTurns: host.sessionRepo.listTurns().length,
			crystallizationBufferRows,
			...(crystallizationError ? { crystallizationError } : {}),
			compiledDirectives: host.compiledDirectives.length,
			pendingDailyEntries: memory.pendingDailyEntries,
			directivesLoaded: host.directivesLoaded,
			identityLoaded: host.state.identityLoaded,
		},
		artifacts: host.state.identityDiagnostics ?? null,
		primitives: {
			computerWorkspace: {
				configured: true,
				backend: "do-sqlite",
				bash: true,
				nativeGit: true,
				r2IdentityMount: Boolean(host.env.TEDI_STORAGE),
			},
			artifactsRepo: {
				configured: Boolean(host.env.ARTIFACTS && host.env.CF_ACCOUNT_ID),
				namespace: TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION,
				repoName: host.state.tediId ?? null,
			},
			objectStore: {
				configured: Boolean(host.env.TEDI_STORAGE),
				prefix: host.state.tediId
					? `${host.state.tediId}/${OBJECT_STORE_PREFIX}`
					: null,
			},
			agentMemory: {
				configured: true,
				profile:
					host.state.orgId && host.state.tediId
						? agentMemoryProfileName(host.state.orgId, host.state.tediId)
						: null,
			},
			r2Sql: {
				configured: Boolean(
					host.r2SqlEnv().accountId &&
					host.r2SqlEnv().warehouse &&
					host.r2SqlEnv().token,
				),
				warehouse: host.r2SqlEnv().warehouse ?? null,
				table: host.r2SqlEnv().table,
			},
		},
	});
}

export async function dequeueAgent(
	host: Pick<
		RuntimeRequestHost,
		| "getSqlRunner"
		| "listSchedules"
		| "cancelSchedule"
		| "dequeueAllByCallback"
		| "dequeueAll"
	>,
	request: Request,
): Promise<Response> {
	// POST /__admin/dequeue — drain the (poison) reflection queue.
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	let rawBody: unknown = {};
	try {
		const text = await request.text();
		rawBody = text.trim().length > 0 ? JSON.parse(text) : {};
	} catch {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const parsed = parseDequeueBody(rawBody);
	if (!parsed.ok) {
		return Response.json({ ok: false, error: parsed.error }, { status: 400 });
	}
	const { callback, cancelSchedules } = parsed.value;

	// agents >= 0.24.0 moved queue items into the Lifecycle job queue and
	// dropped `cf_agents_queues`; a queue item is a `cf_agents_jobs` row
	// owned by the "queue" capability.
	const queueDepth = (): number => {
		try {
			const rows = host.getSqlRunner().sql`
						SELECT id FROM cf_agents_jobs WHERE capability = 'queue'
					` as unknown as Array<{ id: string }>;
			return rows.length;
		} catch {
			return -1;
		}
	};
	const before = queueDepth();

	// Optionally cancel all current schedules first (so a poison job's
	// re-scheduler can't immediately re-enqueue it).
	const canceledScheduleIds: string[] = [];
	let scheduleCancelError: string | undefined;
	if (cancelSchedules) {
		try {
			const list = await host.listSchedules();
			for (const s of list) {
				try {
					const ok = await host.cancelSchedule(s.id);
					if (ok) canceledScheduleIds.push(s.id);
				} catch {
					/* fail-soft per schedule */
				}
			}
		} catch (err) {
			scheduleCancelError = err instanceof Error ? err.message : String(err);
		}
	}

	// Drain the queue. Since agents 0.24.0 `dequeueAll()` /
	// `dequeueAllByCallback()` are asynchronous and return how many items
	// they removed from the Lifecycle job queue.
	let dequeueError: string | undefined;
	let dequeued: number | undefined;
	try {
		dequeued = callback
			? await host.dequeueAllByCallback(callback)
			: await host.dequeueAll();
	} catch (err) {
		dequeueError = err instanceof Error ? err.message : String(err);
	}

	const after = queueDepth();
	return Response.json({
		ok: dequeueError === undefined,
		mode: callback ? "by-callback" : "all",
		...(callback ? { callback } : {}),
		clearedQueueDepthBefore: before,
		queueDepthAfter: after,
		...(dequeued === undefined ? {} : { dequeued }),
		canceledScheduleIds,
		...(scheduleCancelError ? { scheduleCancelError } : {}),
		...(dequeueError ? { error: dequeueError } : {}),
	});
}
