import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { OPERATOR_COMPUTER_SCOPE } from "./computer-workspace-scope";
import { ConversationFacet } from "./conversation-facet";
import { buildRunId, buildWorkflowInstanceId } from "./ledger-turn-identity";
import { releaseOnExit } from "./rpc-lifetime";
import type { RuntimeRequestHost } from "./runtime-request-host";
import { settledWorkflow, terminateWorkflow } from "./workflow-cancellation";
import type { WorkflowDispatchContext } from "./workflow-start-watchdog";

export async function reviewCapabilities(
	host: Pick<RuntimeRequestHost, "ensureIdentity" | "getTools">,
	request: Request,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
): Promise<Response> {
	if (request.method !== "GET")
		return new Response("Method Not Allowed", { status: 405 });
	await host.ensureIdentity(hints);
	return Response.json({
		ok: true,
		nativeTools: Object.keys(host.getTools(OPERATOR_COMPUTER_SCOPE)),
	});
}

export async function cancelDelegatedTurn(
	host: Pick<
		RuntimeRequestHost,
		| "state"
		| "env"
		| "ctx"
		| "recordWorkflowCancellation"
		| "activeTurnAborts"
		| "pageToolBroker"
		| "cascadeCancelFanout"
		| "subAgent"
		| "clearWorkflowDispatch"
	>,
	request: Request,
	url: URL,
): Promise<Response> {
	// Cancel a delegated CHAT_TURN_WORKFLOW instance by its clientRequestId.
	// The kernel cascade derives the workflow ID exactly like async inject. A terminal run is a
	// no-op success. Returns { success, workflowInstanceId }.
	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	const body: unknown = await request.json().catch(() => null);
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return Response.json(
			{ ok: false, success: false, error: "invalid_json" },
			{ status: 400 },
		);
	}
	const cancelPayload = body as {
		client_request_id?: string;
		run_id?: string;
		orphaned_before?: string;
	};
	const cancelClientRequestId = (cancelPayload.client_request_id ?? "").trim();
	if (!cancelClientRequestId) {
		return Response.json(
			{
				ok: false,
				success: false,
				error: "client_request_id is required",
			},
			{ status: 400 },
		);
	}
	const cancelWorkflowInstanceId = buildWorkflowInstanceId(
		cancelClientRequestId,
	);
	// #6 cancel-depth: trip the per-run abort (frees in-flight tools — #4)
	// and cascade the cancel to the fan-out subtree. The cancelled run's
	// runId keys both the abort map and the `${parentRunId}:fanout:` slot
	// ids; the caller may send it explicitly (full-depth cascade) or we
	// fall back to the mcp-surface derivation (additive: an un-updated
	// kernel caller degrades to today's one-hop terminate). All best-effort
	// — never throws into the cancel response.
	const cancelRunId =
		(cancelPayload.run_id ?? "").trim() ||
		buildRunId(host.state.tediId, cancelClientRequestId, "mcp");
	if (url.pathname === "/__internal/cleanup-orphan") {
		const cutoff = Date.parse(cancelPayload.orphaned_before ?? "");
		if (
			!Number.isFinite(cutoff) ||
			cancelPayload.run_id !==
				buildRunId(host.state.tediId, cancelClientRequestId, "mcp")
		) {
			return Response.json(
				{ success: false, error: "invalid_orphan_identity" },
				{ status: 400 },
			);
		}
		const settled = await settledWorkflow(
			host.env.CHAT_TURN_WORKFLOW,
			cancelWorkflowInstanceId,
		);
		if (settled)
			return Response.json({
				success: true,
				detail: settled,
				workflowInstanceId: cancelWorkflowInstanceId,
			});
		const dispatch = await host.ctx.storage.get<WorkflowDispatchContext>(
			`wfctx:${cancelWorkflowInstanceId}`,
		);
		if (
			!dispatch ||
			dispatch.runId !== cancelRunId ||
			!Number.isFinite(dispatch.admittedAt) ||
			dispatch.admittedAt >= cutoff
		) {
			return Response.json(
				{ success: false, error: "orphan_dispatch_unverified" },
				{ status: 409 },
			);
		}
	}
	try {
		await host.recordWorkflowCancellation(cancelRunId);
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		console.warn("[isolate.do] /__internal/cancel tombstone persist failed", {
			exception: exceptionTopology(error),
		});
		return Response.json(
			{
				ok: false,
				success: false,
				workflowInstanceId: cancelWorkflowInstanceId,
				error: `cancel intent could not be persisted: ${error}`,
			},
			{ status: 500 },
		);
	}
	host.activeTurnAborts
		.get(cancelRunId)
		?.abort(new DOMException("run cancelled", "AbortError"));
	host.pageToolBroker.cancelRun(cancelRunId);
	let cascadeTerminated: string[] = [];
	try {
		cascadeTerminated = (await host.cascadeCancelFanout(cancelRunId))
			.terminated;
	} catch (e) {
		console.warn("[isolate.do] /__internal/cancel cascade failed", {
			exception: exceptionTopology(e),
		});
	}
	try {
		const canceledContext = await host.ctx.storage.get<WorkflowDispatchContext>(
			`wfctx:${cancelWorkflowInstanceId}`,
		);
		const abortFacet = async () => {
			if (canceledContext?.runId !== cancelRunId) return;
			const facet = await host.subAgent(
				ConversationFacet,
				canceledContext.sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_"),
			);
			using _facet = releaseOnExit(facet);
			await facet.stopConversationTurn(cancelRunId);
		};
		const [result] = await Promise.all([
			terminateWorkflow(host.env.CHAT_TURN_WORKFLOW, cancelWorkflowInstanceId),
			abortFacet(),
		]);
		// A long workflow sleep may outlive the terminal watchdog.
		if (canceledContext?.runId === cancelRunId)
			await host.clearWorkflowDispatch(cancelWorkflowInstanceId, "cancelled");
		return Response.json({
			...result,
			ok: true,
			success: true,
			workflowInstanceId: cancelWorkflowInstanceId,
			cascadeTerminated,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.warn(
			"[isolate.do] /__internal/cancel workflow terminate failed:",
			msg,
		);
		return Response.json(
			{
				ok: false,
				success: false,
				workflowInstanceId: cancelWorkflowInstanceId,
				error: msg,
				cascadeTerminated,
			},
			{ status: 500 },
		);
	}
}
