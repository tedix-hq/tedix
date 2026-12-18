import {
	EDITABLE_CRON_CALLBACK,
	editableScheduleRow,
	listEditableCrons,
} from "./editable-cron-jobs";
import { cronToolInput } from "./cron-tool-input";
import { memoryDiagnostics } from "./runtime-diagnostics";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { type CompactionResult } from "@tedix/tedi-session/session-repo";
import {
	parseDequeueBody,
	type QueueRow,
	summarizeQueue,
} from "./admin-agent-diag";
import { handleAgentMemoryProjectionInspect } from "./agent-memory-projection";
import { agentMemoryProfileName } from "@tedix/api-contract/utils/agent-memory";
import { handleAgentMemoryProfileDelete } from "./agent-memory-tools";
import { TEDIX_ARTIFACTS_NAMESPACE_PRODUCTION } from "./artifacts-contract";
import { serializeBrainDigest } from "./brain/brain-digest";
import { ConversationFacet } from "./conversation-facet";
import {
	type AdminScheduleSnapshot,
	scheduleToAdminSchedule,
} from "./cron-schedule";
import { OBJECT_STORE_PREFIX } from "./object-store-tools";
import {
	inspectExistingPiFacet,
	piRecoveryFailureCode,
} from "./pi-recovery-diagnostic";
import { utcDateSlug } from "./workspace";
import type { RuntimeRequestHost } from "./runtime-request-host";

async function readJsonObject(
	request: Request,
): Promise<Record<string, unknown> | null> {
	const body: unknown = await request.json().catch(() => null);
	return body !== null && typeof body === "object" && !Array.isArray(body)
		? (body as Record<string, unknown>)
		: null;
}

export async function readDailyLog(
	host: Pick<RuntimeRequestHost, "ensureIdentity" | "state" | "env">,
	url: URL,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	// Ops probe: read a daily-log file straight from the per-tedi CF
	// Artifacts repo. The log holds chat text, so `/debug/*` is refused
	// above for anyone but a service-binding caller.
	if (!(await adminAuthorized()))
		return new Response("Forbidden", { status: 403 });
	await host.ensureIdentity(hints);
	const { tediId, slug } = host.state;
	if (!tediId) return new Response("no tediId", { status: 412 });
	const artifacts = host.env.ARTIFACTS;
	if (!artifacts) return new Response("no ARTIFACTS binding", { status: 412 });
	const date = url.searchParams.get("date") ?? utcDateSlug(Date.now());
	const { readFileFromExistingRepo } = await import("./artifacts-git-read");
	const path = `workspace/daily/${date}.md`;
	const content = await readFileFromExistingRepo(
		artifacts,
		host.env.CF_ACCOUNT_ID,
		"tedix-prod",
		tediId,
		path,
	);
	if (content == null)
		return Response.json(
			{ ok: false, path, error: "not_found" },
			{ status: 404 },
		);
	return Response.json({ ok: true, tediId, slug, path, content });
}

export async function flushDailyLog(
	host: Pick<
		RuntimeRequestHost,
		"ensureIdentity" | "onDailyLogFlush" | "state"
	>,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized()))
		return new Response("Forbidden", { status: 403 });
	await host.ensureIdentity(hints);
	await host.onDailyLogFlush();
	return Response.json({
		ok: true,
		pending: (host.state.pendingDailyEntries ?? []).length,
	});
}

export async function inspectPiRecovery(
	host: Pick<RuntimeRequestHost, "dynamicAgents">,
	request: Request,
	url: URL,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "GET")
		return new Response("Method Not Allowed", { status: 405 });
	if (!(await adminAuthorized()))
		return new Response("Forbidden", { status: 403 });
	try {
		return Response.json(
			await inspectExistingPiFacet({
				sessionKey: url.searchParams.get("sessionKey") ?? "",
				operationId: url.searchParams.get("operationId") ?? undefined,
				has: (name) => host.dynamicAgents.has(ConversationFacet, name),
				get: (name) => host.dynamicAgents.get(ConversationFacet, name),
			}),
		);
	} catch (error) {
		const code = piRecoveryFailureCode(error);
		console.error(`[tedi.pi.recovery] Diagnostic read unavailable: ${code}`);
		return Response.json({ ok: false, error: code }, { status: 503 });
	}
}

export async function restartAgent(
	host: Pick<RuntimeRequestHost, "ctx" | "state">,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	// Abort AFTER this response flushes (microtask) so the caller gets a
	// clean 200; the reset then drops the in-memory instance and the next
	// turn re-instantiates from the deployed bundle.
	queueMicrotask(() => {
		try {
			(host.ctx as DurableObjectState).abort("admin restart");
		} catch {
			/* abort may throw as it tears down; that's expected */
		}
	});
	return Response.json({
		ok: true,
		restarted: true,
		slug: host.state.slug,
	});
}

export async function readBrainDigest(
	host: Pick<
		RuntimeRequestHost,
		"ensureBrainDigestLoaded" | "brainDigest" | "state"
	>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	await host.ensureBrainDigestLoaded();
	const digest = host.brainDigest;
	return Response.json({
		ok: true,
		slug: host.state.slug,
		digestPresent: digest != null,
		serialized: digest != null ? serializeBrainDigest(digest) : null,
		factCount: digest != null ? digest.factCount : null,
		domains: digest != null ? digest.domains : null,
	});
}

export async function readDirectives(
	host: Pick<
		RuntimeRequestHost,
		"ensureDirectivesLoaded" | "state" | "compiledDirectives"
	>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	await host.ensureDirectivesLoaded();
	return Response.json({
		ok: true,
		slug: host.state.slug,
		directiveCount: host.compiledDirectives.length,
		directives: host.compiledDirectives.map((d) => ({
			strength: d.strength,
			directive: d.directive,
			category: d.category,
			evidenceCount: d.evidenceCount,
			successRate: d.successRate,
			provenanceHash: d.provenanceHash,
			compiledAt: d.compiledAt,
			lastMatchedAt: d.lastMatchedAt,
		})),
	});
}

export async function resolveDurableCode(
	host: Pick<
		RuntimeRequestHost,
		| "ensureIdentity"
		| "rejectDurableCodeExecution"
		| "approveDurableCodeExecution"
		| "getDurableCodeExecution"
	>,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized())) {
		return Response.json(
			{ error: "Forbidden", message: "Admin endpoint" },
			{ status: 403 },
		);
	}
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	await host.ensureIdentity(hints);
	const body = await readJsonObject(request);
	if (!body) {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const executionId =
		typeof body.executionId === "string" ? body.executionId.trim() : "";
	if (!executionId || !body.decision) {
		return Response.json(
			{ ok: false, error: "executionId and decision are required" },
			{ status: 400 },
		);
	}
	if (body.decision === "reject") {
		const seq = body.seq;
		if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
			return Response.json(
				{ ok: false, error: "seq is required for rejection" },
				{ status: 400 },
			);
		}
		const result = await host.rejectDurableCodeExecution(executionId, seq);
		return Response.json({ ok: result.ok, result });
	}

	const result = await host.approveDurableCodeExecution(executionId);
	if (result.status !== "error") return Response.json({ ok: true, result });
	const current = await host.getDurableCodeExecution(executionId);
	const currentStatus =
		current && typeof current === "object" && "status" in current
			? (current as { status?: unknown }).status
			: null;
	const alreadyResolved =
		currentStatus === "completed" ||
		currentStatus === "rejected" ||
		currentStatus === "rolled_back";
	return Response.json({
		ok: alreadyResolved,
		alreadyResolved,
		result: alreadyResolved ? current : result,
	});
}

export async function manageWorkflows(
	host: Pick<RuntimeRequestHost, "ensureIdentity">,
	request: Request,
	url: URL,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	await host.ensureIdentity(hints);

	if (url.pathname === "/__admin/workflow-list") {
		const limit = Math.min(
			Number.parseInt(url.searchParams.get("limit") ?? "20", 10) || 20,
			100,
		);
		try {
			const page = (
				host as unknown as {
					getWorkflows: (criteria: { limit?: number; status?: string }) => {
						workflows: Array<Record<string, unknown>>;
					};
				}
			).getWorkflows({ limit });
			return Response.json({ ok: true, workflows: page.workflows });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			return Response.json({ ok: false, error: msg }, { status: 500 });
		}
	}

	// POST /__admin/workflow-restart  { workflowId, resetTracking? }
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	const body = await readJsonObject(request);
	if (!body) {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const workflowId =
		typeof body.workflowId === "string" ? body.workflowId.trim() : "";
	if (!workflowId) {
		return Response.json(
			{ ok: false, error: "workflowId required" },
			{ status: 400 },
		);
	}
	try {
		await (
			host as unknown as {
				restartWorkflow: (
					id: string,
					opts?: { resetTracking?: boolean },
				) => Promise<void>;
			}
		).restartWorkflow(workflowId, {
			resetTracking: body.resetTracking === true,
		});
		return Response.json({ ok: true, workflowId });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return Response.json(
			{ ok: false, workflowId, error: msg },
			{ status: 500 },
		);
	}
}

export async function forceCompact(
	host: Pick<
		RuntimeRequestHost,
		"ensureIdentity" | "prepareCompaction" | "runCompaction" | "state" | "name"
	>,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	await host.ensureIdentity(hints);

	let rawBody: unknown = {};
	try {
		const text = await request.text();
		rawBody = text.trim().length > 0 ? JSON.parse(text) : {};
	} catch {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const body = (rawBody ?? {}) as {
		sessionKey?: unknown;
		keepRecentTokens?: unknown;
	};
	const sessionKey =
		typeof body.sessionKey === "string" && body.sessionKey.trim().length > 0
			? body.sessionKey
			: DEFAULT_SESSION_KEY;
	// Default 0 ⇒ always cut (force). An operator may pass a real budget to
	// test the threshold path instead.
	const keepRecentTokens =
		typeof body.keepRecentTokens === "number" &&
		Number.isFinite(body.keepRecentTokens) &&
		body.keepRecentTokens >= 0
			? body.keepRecentTokens
			: 0;

	let result: CompactionResult | null = null;
	let compactError: string | undefined;
	try {
		const operationId = await host.prepareCompaction(sessionKey, {
			keepRecentTokens,
		});
		result = await host.runCompaction(sessionKey, undefined, operationId);
	} catch (err) {
		compactError = err instanceof Error ? err.message : String(err);
	}
	return Response.json({
		ok: compactError === undefined,
		slug: host.state.slug || host.name || null,
		tediId: host.state.tediId ?? null,
		conversationId: buildTediConversationId({
			tediRef: host.state.slug || host.state.tediId,
			sessionKey,
		}),
		sessionKey,
		keepRecentTokens,
		compacted: result?.compacted ?? false,
		...(result?.compacted
			? {
					summaryChars: result.summaryChars,
					tokensBefore: result.tokensBefore,
					firstKeptEntryId: result.firstKeptEntryId,
					markerTs: result.markerTs,
				}
			: {}),
		...(compactError ? { error: compactError } : {}),
	});
}

export async function manageAgentState(
	host: Pick<
		RuntimeRequestHost,
		| "ensureIdentity"
		| "unknownRecord"
		| "listSchedules"
		| "cronTool"
		| "agentMemoryProfile"
		| "env"
		| "state"
		| "ctx"
		| "name"
		| "eventOutbox"
		| "getSqlRunner"
		| "getCrystallizationStore"
		| "activeTurnBinding"
		| "ensureDirectivesLoaded"
		| "sessionRepo"
		| "compiledDirectives"
		| "directivesLoaded"
		| "r2SqlEnv"
		| "cancelSchedule"
		| "dequeueAllByCallback"
		| "dequeueAll"
	>,
	request: Request,
	url: URL,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	await host.ensureIdentity(hints);
	if (url.pathname === "/__admin/schedules/cancel") {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		const input = host.unknownRecord(await request.json().catch(() => null));
		if (
			typeof input?.id !== "string" ||
			typeof input.userId !== "string" ||
			typeof input.ownsTedi !== "boolean"
		)
			return Response.json(
				{ error: "Invalid schedule request" },
				{ status: 400 },
			);
		const row = (await host.listSchedules()).find(
			(item) => item.id === input.id,
		);
		const schedule = row ? scheduleToAdminSchedule(row) : null;
		if (
			!schedule ||
			schedule.callback !== "onCronFire" ||
			schedule.source === "template"
		)
			return Response.json({ removed: false }, { status: 404 });
		const guest = schedule.sessionTarget?.startsWith("workspace-reminder:");
		const ownsGuest = schedule.guestReminder
			? schedule.guestReminder.userId === input.userId
			: Array.isArray(input.legacySessionTargets) &&
				input.legacySessionTargets.includes(schedule.sessionTarget);
		if (guest ? !ownsGuest : !input.ownsTedi)
			return Response.json({ removed: false }, { status: 404 });
		const result = host.unknownRecord(
			await host.cronTool({ action: "remove", id: schedule.id }),
		);
		if (result?.protected)
			return Response.json({ removed: false }, { status: 409 });
		return Response.json({ removed: result?.removed === true });
	}
	if (
		url.pathname === "/__admin/schedules/create" ||
		url.pathname === "/__admin/schedules/update"
	) {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		const update = url.pathname === "/__admin/schedules/update";
		const body = host.unknownRecord(await request.json().catch(() => null));
		const job = host.unknownRecord(body?.job);
		const id = typeof body?.id === "string" ? body.id.trim() : "";
		const session =
			typeof body?.sessionKey === "string" && body.sessionKey.trim()
				? body.sessionKey.trim()
				: undefined;
		const parsed = cronToolInput.safeParse({
			action: update ? "edit" : "add",
			...(update ? { id } : {}),
			job: update && session ? { ...job, sessionTarget: session } : job,
		});
		if (
			!parsed.success ||
			(update && !id) ||
			(!update && String(job?.name ?? "").startsWith("chat-reminder-"))
		)
			return Response.json(
				{ error: "Invalid schedule request" },
				{ status: 400 },
			);
		if (update) {
			const current =
				[...(await listEditableCrons(host.ctx.storage)).values()]
					.map(editableScheduleRow)
					.find((row) => row.id === id) ??
				(await host.listSchedules()).find((row) => row.id === id);
			const schedule = current ? scheduleToAdminSchedule(current) : null;
			if (
				!schedule ||
				schedule.callback !== "onCronFire" ||
				schedule.guestReminder ||
				schedule.sessionTarget?.startsWith("workspace-reminder:")
			)
				return Response.json({ ok: false }, { status: 404 });
		}
		const result = host.unknownRecord(
			await host.cronTool(parsed.data, session),
		);
		if (result?.protected) return Response.json(result, { status: 409 });
		return Response.json(
			result ?? { ok: false, error: "The tedi scheduler returned no result" },
		);
	}
	if (url.pathname === "/__admin/agent-memory/inspect") {
		return handleAgentMemoryProjectionInspect(request, () =>
			host.agentMemoryProfile(),
		);
	}
	if (url.pathname === "/__admin/agent-memory/delete-profile") {
		return handleAgentMemoryProfileDelete(
			request,
			host.env.AGENT_MEMORY,
			host.state.orgId!,
			host.state.tediId!,
		);
	}
	// The Schedule tab reads logical cron jobs alongside maintenance schedules.
	if (url.pathname === "/__admin/schedules") {
		if (request.method !== "GET") {
			return new Response("Method Not Allowed", { status: 405 });
		}
		let schedules: AdminScheduleSnapshot[] = [];
		let scheduleError: string | undefined;
		try {
			const editable = [
				...(await listEditableCrons(host.ctx.storage)).values(),
			];
			const ids = new Set(editable.map((job) => job.id));
			const native = (await host.listSchedules()).filter(
				(row) => row.callback !== EDITABLE_CRON_CALLBACK && !ids.has(row.id),
			);
			schedules = [...native, ...editable.map(editableScheduleRow)].map(
				scheduleToAdminSchedule,
			);
		} catch (err) {
			scheduleError = err instanceof Error ? err.message : String(err);
		}
		return Response.json({
			ok: true,
			tediId: host.state.tediId ?? null,
			slug: host.state.slug || host.name || null,
			schedules,
			...(scheduleError ? { error: scheduleError } : {}),
		});
	}

	// GET /__admin/agent-diag — read-only snapshot.
	if (url.pathname === "/__admin/agent-diag") {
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
