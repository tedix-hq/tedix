import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { type CompactionResult } from "@tedix/tedi-session/session-repo";
import { handleAgentMemoryProjectionInspect } from "./agent-memory-projection";
import { handleAgentMemoryProfileDelete } from "./agent-memory-tools";
import { serializeBrainDigest } from "./brain/brain-digest";
import { dequeueAgent, inspectAgent } from "./request-admin-diagnostics";
import { readRuntimeLegacyShapes } from "./request-admin-legacy-shapes";
import { manageSchedules } from "./request-admin-schedules";
import {
	withholdBillingFigures,
	WITHHOLD_BILLING_PATH,
} from "./request-withhold-billing";
import type { RuntimeRequestHost } from "./runtime-request-host";

async function readJsonObject(
	request: Request,
): Promise<Record<string, unknown> | null> {
	const body: unknown = await request.json().catch(() => null);
	return body !== null && typeof body === "object" && !Array.isArray(body)
		? (body as Record<string, unknown>)
		: null;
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
		| "subAgent"
		| "hasSubAgent"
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
	if (url.pathname === "/__admin/agent-diag")
		return inspectAgent(host, request, url);
	if (url.pathname === WITHHOLD_BILLING_PATH)
		return withholdBillingFigures(host, request);
	if (url.pathname === "/__admin/legacy-shapes") {
		if (request.method !== "GET")
			return new Response("Method Not Allowed", { status: 405 });
		return Response.json({
			ok: true,
			...(await readRuntimeLegacyShapes(host)),
		});
	}
	if (
		url.pathname === "/__admin/schedules" ||
		url.pathname === "/__admin/schedules/cancel" ||
		url.pathname === "/__admin/schedules/create" ||
		url.pathname === "/__admin/schedules/update"
	)
		return manageSchedules(host, request, url);
	return dequeueAgent(host, request);
}
