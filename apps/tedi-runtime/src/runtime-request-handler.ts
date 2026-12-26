import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { isAdminAuthorized } from "./admin-agent-diag";
import { targetsInternalRoute } from "./internal-route";
import {
	manageBrowserLoginSession,
	readBrowserTakeoverStatus,
} from "./request-browser-admin";
import {
	handlePrivateDelegationCheck,
	PRIVATE_DELEGATION_CHECK_PATH,
} from "./private-delegation-check";
import {
	readChatHistory,
	readEmbeddedTranscript,
	streamChat,
	resolvePageTool,
	warmChat,
	steerRun,
} from "./request-internal-chat";
import { injectTurn, injectMeshTurn } from "./request-inject";
import { reviewCapabilities, cancelDelegatedTurn } from "./request-delegation";
import { manageFanoutSlots, dispatchFanoutBatch } from "./request-fanout";
import {
	authorizeCodeSession,
	drainRepoCommit,
	resumeCodeExecution,
} from "./request-code-sessions";
import { serveMcp } from "./request-mcp";
import { readDailyLog, flushDailyLog } from "./request-daily-log";
import { WITHHOLD_BILLING_PATH } from "./request-withhold-billing";
import { inspectPiRecovery, restartAgent } from "./request-admin-recovery";
import {
	readBrainDigest,
	readDirectives,
	resolveDurableCode,
	manageWorkflows,
	forceCompact,
	manageAgentState,
} from "./request-admin";
import {
	refreshRuntimeConfig,
	syncRuntimeCrons,
} from "./request-runtime-config";
import { consultVoice } from "./request-voice";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function handleRuntimeRequest(
	host: RuntimeRequestHost,
	request: Request,
): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === PRIVATE_DELEGATION_CHECK_PATH)
		return handlePrivateDelegationCheck(request, host.ctx, host.env);
	// `/__internal/*` and `/debug/*` are this DO's privileged control surface. The Worker edge
	// refuses an untrusted caller before the DO wakes, but the DO's `fetch` is
	// reachable by anything holding the `TEDI_AGENT` binding and by any later
	// edge rewrite, so the DO checks the hop itself: only a trusted caller
	// stamps the service-binding marker (the edge after its own check, the
	// mesh and voice DO-to-DO calls), and the edge drops it from every
	// untrusted inbound request. Refused before any handler reads identity.
	if (targetsInternalRoute(url) && !isServiceBinding(request.headers)) {
		return Response.json(
			{ error: "Forbidden", message: "Internal route" },
			{ status: 403 },
		);
	}
	const hints = host.hintsFromHeaders(request.headers);
	if (url.pathname === "/__internal/poppy") {
		if (request.method !== "POST") return new Response(null, { status: 405 });
		await host.ensureIdentity(hints);
		return host.handlePoppy(request);
	}
	if (
		url.pathname === "/get-messages" ||
		url.pathname.endsWith("/get-messages")
	)
		return readChatHistory(host, request, url, hints);
	if (url.pathname === host.TELEGRAM_WEBHOOK_PATH) {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		await host.ensureIdentity(hints);
		const telegram = await host.nativeTelegram();
		return telegram
			? telegram.handleRequest(request)
			: new Response("Not Found", { status: 404 });
	}
	const adminAuthorized = () =>
		isAdminAuthorized({
			request,
			masterKey: (host.env as { SECRETS_MASTER_KEY?: string })
				.SECRETS_MASTER_KEY,
		});
	if (url.pathname === "/__internal/browser/takeover-status")
		return readBrowserTakeoverStatus(host, request, adminAuthorized);
	if (url.pathname === "/__internal/browser/login-session")
		return manageBrowserLoginSession(host, request, adminAuthorized);
	if (url.pathname === "/__internal/config/refresh")
		return refreshRuntimeConfig(host, request, url, hints);
	if (url.pathname === "/__internal/cron/sync")
		return syncRuntimeCrons(host, request, url, hints);
	if (url.pathname === "/__internal/chat/stream")
		return streamChat(host, request, url, hints);
	if (url.pathname === "/__internal/page-tool/result")
		return resolvePageTool(host, request);
	if (url.pathname === "/__internal/chat/warm") return warmChat(host, request);
	if (url.pathname === "/__internal/steer-run")
		return steerRun(host, request, hints);
	if (url.pathname === "/__internal/inject")
		return injectTurn(host, request, hints);
	if (url.pathname === "/__internal/review-capabilities")
		return reviewCapabilities(host, request, hints);
	if (
		url.pathname === "/__internal/cancel" ||
		url.pathname === "/__internal/cleanup-orphan"
	)
		return cancelDelegatedTurn(host, request, url);
	// ---- Fan-out slots read endpoint -----------------------------------------
	// GET /__internal/fanout-slots?parent_run_id=<id>&limit=<n>
	// Returns live fanoutslot records for a given parentRunId. Only slots still
	// alive in DO storage (queued/running children) are returned; terminal
	// children have had their slots cleared by clearFanoutSlot. Auth: service
	// binding OR X-Tedix-Admin-Token === SECRETS_MASTER_KEY. Flag-gated.
	if (url.pathname === "/__internal/fanout-slots")
		return manageFanoutSlots(host, request, url, adminAuthorized);
	// ---- Work-item fan-out batch endpoint ------------------------------------
	// Accepts N INDEPENDENT items and fans each out as its own CHAT_TURN_WORKFLOW
	// instance (Phase 1). Auth: X-Tedix-Admin-Token === SECRETS_MASTER_KEY OR service
	// binding — same trust model as /__internal/cm-session/* and /__admin/restart.
	// Live-prove trigger: POST /__internal/fanout-batch with:
	//   { "parent_run_id": "<runId>", "items": [
	//       { "client_request_id": "item-1", "text": "task one", "independent": true },
	//       { "client_request_id": "item-2", "text": "task two", "independent": true }
	//   ]}
	// Confirm: `cf workflows instances list CHAT_TURN_WORKFLOW` shows 2 distinct
	// concurrent instance ids; `cf workflows instances get <id>` for each.
	if (url.pathname === "/__internal/fanout-batch")
		return dispatchFanoutBatch(host, request, hints, adminAuthorized);
	// ---- Code Mode session authorization endpoints ---------------------------
	// Operator/kernel pre-authorizes a coding session (sessionKey) for `execute`.
	// Gate: X-Tedix-Admin-Token === SECRETS_MASTER_KEY OR service binding.
	// Mirrors the /__admin/restart trust model.
	if (
		url.pathname === "/__internal/cm-session/authorize" ||
		url.pathname === "/__internal/cm-session/revoke"
	)
		return authorizeCodeSession(host, request, url, adminAuthorized);
	// ---- repo_commit approval drain endpoint ---------------------------------
	// Approval rows live in D1, but repo_commit changesets live in this tedi
	// DO's local ledger. The API approval resolver calls this route after the
	// pending->resolved latch so the DO can commit/abandon exactly once.
	if (url.pathname === "/__internal/repo-commit/drain")
		return drainRepoCommit(host, request, hints, adminAuthorized);
	// ---- Code Mode execution replay authorization ----------------------------
	// Authorize one exact-code replay for a parked execution. The parked code
	// remains in this DO and is never run server-side from this route.
	if (url.pathname === "/__internal/cm-executions/resume")
		return resumeCodeExecution(host, request, adminAuthorized);
	if (url.pathname === "/__internal/mesh/inject")
		return injectMeshTurn(host, request, hints);
	if (url.pathname === "/__internal/voice/consult")
		return consultVoice(host, request, hints);
	if (url.pathname === "/__internal/messages/read")
		return readEmbeddedTranscript(host, request, hints);
	// /__internal/inbound-email removed (P9.2) — inbound email now flows via
	// the Agents SDK `routeAgentEmail()` primitive in email-ingress.ts, which
	// invokes `Agent.onEmail()` directly through the DO namespace binding.
	if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/"))
		return serveMcp(host, request, hints);
	if (url.pathname === "/debug/daily-log")
		return readDailyLog(host, url, hints, adminAuthorized);
	if (url.pathname === "/debug/flush-daily-log")
		return flushDailyLog(host, hints, adminAuthorized);
	// Read only an already registered Pi facet; no create/submit/resume path.
	if (url.pathname === "/__admin/pi-recovery")
		return inspectPiRecovery(host, request, url, adminAuthorized);

	// ----- Admin: force a DO restart (reload newly-deployed bundle code) -----
	// A warm DO singleton keeps running the code it was instantiated with;
	// the 5-min cron keeps it warm so it never idle-evicts to pick up a new
	// deploy. `ctx.abort()` forcibly resets the DO so the NEXT request
	// re-instantiates it from the current (newly-deployed) bundle. Same gate
	// as the workflow-control admin routes (token OR service binding).
	if (url.pathname === "/__admin/restart")
		return restartAgent(host, adminAuthorized);
	// ----- Admin: brain-digest inspector -----
	// GET /__admin/brain-digest — returns the exact string serializeBrainDigest
	// produces (what the system prompt sees) plus metadata for quality inspection.
	// Admin token (X-Tedix-Admin-Token === SECRETS_MASTER_KEY)
	// OR service-binding trust.
	if (url.pathname === "/__admin/brain-digest")
		return readBrainDigest(host, adminAuthorized);
	// GET /__admin/directives — the FULL compiled directive bodies (text,
	// strength, evidence counts, provenance hashes). Same admin gate.
	// Added per benchmark-review feedback: prior runs
	// archived only directiveCount, so directive-BODY claims rested on offline
	// corpus re-derivation instead of a committed artifact.
	if (url.pathname === "/__admin/directives")
		return readDirectives(host, adminAuthorized);
	// ----- Admin: resolve a delegated durable Code Mode approval -----
	if (url.pathname === "/__admin/durable-code/resolve")
		return resolveDurableCode(host, request, hints, adminAuthorized);

	// ----- Admin: workflow control (P11.3) -----
	// `/__admin/workflow-list` and `/__admin/workflow-restart` are gated by
	// a shared-secret `X-Tedix-Admin-Token` matching `env.SECRETS_MASTER_KEY`
	// OR a trusted service binding (`isServiceBinding`). The shared-secret path lets a
	// local operator shell (not a service binding) authenticate without a
	// binding hop.
	if (
		url.pathname === "/__admin/workflow-list" ||
		url.pathname === "/__admin/workflow-restart"
	)
		return manageWorkflows(host, request, url, hints, adminAuthorized);

	// ----- Admin: FORCE compaction (proof hook) -----
	// `/__admin/force-compact` (POST) forces a compaction pass on a session
	// REGARDLESS of the keep-recent-token budget, so the observability proof
	// does not require a 20k-token conversation to cross the default threshold.
	// It runs `compactSession` with `keepRecentTokens: 0` (always cuts) through
	// the SAME `runCompaction` seam the queue uses — so the canonical
	// `context.compacted` ledger event is emitted identically. Shares the EXACT
	// operator-only guard (`X-Tedix-Admin-Token` == `SECRETS_MASTER_KEY` OR the
	// service-binding trust shape) used by every other `/__admin/*` route, so it
	// is NOT publicly reachable. The edge (`index.ts`) forwards all `/__admin/*`
	// through unchanged; the gate lives here so the secret never crosses the
	// Worker bundle boundary.
	if (url.pathname === "/__admin/force-compact")
		return forceCompact(host, request, hints, adminAuthorized);
	if (
		url.pathname === "/__admin/agent-diag" ||
		url.pathname === "/__admin/legacy-shapes" ||
		url.pathname === WITHHOLD_BILLING_PATH ||
		url.pathname === "/__admin/schedules" ||
		url.pathname === "/__admin/schedules/cancel" ||
		url.pathname === "/__admin/schedules/create" ||
		url.pathname === "/__admin/schedules/update" ||
		url.pathname === "/__admin/dequeue" ||
		url.pathname === "/__admin/agent-memory/inspect" ||
		url.pathname === "/__admin/agent-memory/delete-profile"
	)
		return manageAgentState(host, request, url, hints, adminAuthorized);

	if (url.pathname === "/health") {
		return Response.json({
			status: "ok",
			service: "tedi-runtime-do",
			slug: host.state.slug || host.name || null,
			recentTurnCount: host.sessionRepo.listTurns().length,
		});
	}
	return new Response("Not Found", { status: 404 });
}
