import { CmSessionGate } from "./cm-execution-gate";
import { CmExecutionStore } from "./cm-execution-store";
import type { RuntimeRequestHost } from "./runtime-request-handler";

async function readJsonObject(
	request: Request,
): Promise<Record<string, unknown> | null> {
	const body: unknown = await request.json().catch(() => null);
	return body !== null && typeof body === "object" && !Array.isArray(body)
		? (body as Record<string, unknown>)
		: null;
}

export async function authorizeCodeSession(
	host: Pick<RuntimeRequestHost, "ctx">,
	request: Request,
	url: URL,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	const body = await readJsonObject(request);
	if (!body) {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const sessionKey =
		typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
	if (!sessionKey) {
		return Response.json(
			{ ok: false, error: "sessionKey is required" },
			{ status: 400 },
		);
	}
	const gate = new CmSessionGate(host.ctx.storage);
	const isRevoke = url.pathname === "/__internal/cm-session/revoke";
	if (isRevoke) {
		await gate.revokeSession(sessionKey);
		console.log(
			JSON.stringify({
				_cm: "session_revoked",
				sessionKey,
			}),
		);
		return Response.json({ ok: true, action: "revoked", sessionKey });
	}
	const authorizer = body.authorized_by ?? "operator";
	if (typeof authorizer !== "string") {
		return Response.json(
			{ ok: false, error: "authorized_by must be a string" },
			{ status: 400 },
		);
	}
	const authorizedBy = authorizer.trim();
	await gate.authorizeSession(sessionKey, authorizedBy);
	console.log(
		JSON.stringify({
			_cm: "session_authorized",
			sessionKey,
			authorizedBy,
		}),
	);
	return Response.json({
		ok: true,
		action: "authorized",
		sessionKey,
		authorizedBy,
	});
}

export async function drainRepoCommit(
	host: Pick<RuntimeRequestHost, "ensureIdentity" | "repoCommitDrainTool">,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	const body = await readJsonObject(request);
	if (!body) {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const approvalRequestId =
		typeof body.approvalRequestId === "string" &&
		body.approvalRequestId.trim().length > 0
			? body.approvalRequestId.trim()
			: undefined;
	const executionLedgerId =
		typeof body.executionLedgerId === "string" &&
		body.executionLedgerId.trim().length > 0
			? body.executionLedgerId.trim()
			: undefined;
	if (!approvalRequestId && !executionLedgerId) {
		return Response.json(
			{
				ok: false,
				error: "approvalRequestId or executionLedgerId is required",
			},
			{ status: 400 },
		);
	}
	await host.ensureIdentity(hints);
	const result = await host.repoCommitDrainTool({
		...(approvalRequestId ? { approvalRequestId } : {}),
		...(executionLedgerId ? { executionLedgerId } : {}),
	});
	return Response.json(result);
}

export async function resumeCodeExecution(
	host: Pick<RuntimeRequestHost, "getSqlRunner" | "ctx">,
	request: Request,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	const body = await readJsonObject(request);
	if (!body) {
		return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
	}
	const executionId =
		typeof body.execution_id === "string" ? body.execution_id.trim() : "";
	if (!executionId) {
		return Response.json(
			{ ok: false, error: "execution_id is required" },
			{ status: 400 },
		);
	}
	const execStore = new CmExecutionStore(host.getSqlRunner());
	const row = execStore.get(executionId);
	if (!row) {
		return Response.json(
			{
				ok: false,
				error: "execution_not_found",
				execution_id: executionId,
			},
			{ status: 404 },
		);
	}
	if (row.status !== "parked") {
		return Response.json({
			ok: false,
			error: "execution_not_parked",
			execution_id: executionId,
			status: row.status,
		});
	}
	// Operator force-resume: authorize one replay of the parked row's exact
	// code hash (mirrors the approval-drain's approved path). The parked code
	// is never re-run server-side.
	const sessionGate = new CmSessionGate(host.ctx.storage);
	await sessionGate.authorizeReplay({
		sessionKey: row.session_id,
		codeHash: row.code_hash,
		sourceExecutionId: row.id,
		authorizedBy: "operator",
	});
	execStore.markReplayAuthorized(executionId, "operator");
	return Response.json({
		ok: true,
		execution_id: executionId,
		session_id: row.session_id,
		code_hash: row.code_hash,
		status: "replay_authorized",
		message:
			"Exact execute replay authorized. Re-issue the same `execute` code in this session and it will run inline once.",
	});
}
