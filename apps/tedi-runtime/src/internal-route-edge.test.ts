/**
 * The tedi DO serves its privileged `/__internal/*` routes by exact pathname
 * and trusts that only this Worker's own edge or a service-binding caller can
 * reach them. This proves the edge keeps that promise: an untrusted request
 * (no service-binding marker, forged identity headers, any spelling of the
 * path) never reaches a DO `/__internal/*` handler, while the trusted callers
 * that legitimately use those paths through the binding keep working.
 */
import assert from "node:assert/strict";
import { EDGE_TEDI, edgeFetch, tediRequest } from "../test/tedi-edge";
import { SESSION_OBJECTIVE_PILOT_PATH } from "./session-objective-pilot";
import { TELEGRAM_SECRET_PILOT_PATH } from "./telegram-secret-pilot";

const INTERNAL_ROUTES = [
	"/__internal/inject",
	"/__internal/mesh/inject",
	"/__internal/chat/stream",
	"/__internal/chat/warm",
	"/__internal/cancel",
	"/__internal/cleanup-orphan",
	"/__internal/page-tool/result",
	"/__internal/messages/read",
	"/__internal/review-capabilities",
	"/__internal/browser/takeover-status",
	"/__internal/browser/login-session",
	"/__internal/cm-session/authorize",
	"/__internal/cm-session/revoke",
	"/__internal/repo-commit/drain",
	"/__internal/cm-executions/resume",
	"/__internal/fanout-slots",
	"/__internal/fanout-batch",
	"/__internal/voice/consult",
	"/__internal/config/refresh",
	"/__internal/cron/sync",
];

/** Identity headers the DO and edge treat as authority when stamped internally. */
const FORGED_HEADERS = {
	"X-Tedi-Id": EDGE_TEDI.id,
	"X-Tedi-Org-Id": EDGE_TEDI.organizationId,
	"X-Tedi-Slug": EDGE_TEDI.slug,
	"X-Tedi-Auth-Subject": "forged-user",
	"X-Tedi-Auth-TediId": EDGE_TEDI.id,
	"X-Tedi-Auth-OrgId": EDGE_TEDI.organizationId,
	"X-Tedix-Admin-Token": "forged",
	"X-Tedix-Can-Approve-Tools": "true",
	"X-Tedix-Can-Manage-Durable-Code": "true",
	"Content-Type": "application/json",
};

// Probe each privileged endpoint directly. Alternate spellings exercise the
// shared prefix guard; dot segments already disappear in the Request URL.
for (const path of [
	...INTERNAL_ROUTES,
	"//__internal/inject",
	"/__internal/inject/",
	"/%5F%5Finternal/inject",
	"/_%5Finternal/inject",
	"/__INTERNAL/inject",
	`/__internal/inject?slug=${EDGE_TEDI.slug}`,
]) {
	for (const method of ["GET", "POST"]) {
		const run = await edgeFetch(
			tediRequest(path, {
				method,
				headers: FORGED_HEADERS,
				body: method === "POST" ? JSON.stringify({ text: "hi" }) : null,
			}),
		);
		const label = `${method} ${path}`;
		assert.equal(run.forwarded.length, 0, `${label} reached the DO`);
		assert.ok(
			run.response.status === 403 || run.response.status === 404,
			`${label} answered ${run.response.status}, expected 403 or 404`,
		);
	}
}

// --- the daily-log probes hold chat text and are not public ---
// A fixed `X-Tedix-Debug: 1` header was once their only guard.
for (const route of ["/debug/daily-log", "/debug/flush-daily-log"]) {
	for (const path of [
		route,
		`/${route}`,
		`${route}/`,
		`/%64ebug${route.slice("/debug".length)}`,
		`/DEBUG${route.slice("/debug".length)}`,
		`${route}?date=2026-11-10`,
	]) {
		const run = await edgeFetch(
			tediRequest(path, {
				headers: { ...FORGED_HEADERS, "X-Tedix-Debug": "1" },
			}),
		);
		assert.equal(run.forwarded.length, 0, `${path} reached the DO`);
		assert.ok(
			run.response.status === 403 || run.response.status === 404,
			`${path} answered ${run.response.status}`,
		);
	}
}

// --- a stray marker on a public hop is not trust by itself ---
// The edge trusts only the exact service-binding marker value; a forged
// `X-Service-Binding` with any other value is still an external caller.
{
	const run = await edgeFetch(
		tediRequest("/__internal/inject", {
			method: "POST",
			headers: { ...FORGED_HEADERS, "X-Service-Binding": "1" },
			body: JSON.stringify({ text: "hi" }),
		}),
	);
	assert.equal(run.forwarded.length, 0);
	assert.ok(run.response.status === 403 || run.response.status === 404);
}

// A pilot route must reject public requests at the edge even when the tedi is
// enabled, and stay closed for a tedi the operator did not designate.
for (const [path, designation] of [
	[SESSION_OBJECTIVE_PILOT_PATH, "SESSION_OBJECTIVE_PILOT"],
	[TELEGRAM_SECRET_PILOT_PATH, "TELEGRAM_SECRET_PILOT"],
] as const) {
	for (const serviceBinding of [false, true]) {
		const run = await edgeFetch(
			tediRequest(path, {
				method: "POST",
				body: JSON.stringify({ phase: "prepare" }),
				serviceBinding,
			}),
			{
				env: {
					[designation]: `${EDGE_TEDI.organizationId}:${EDGE_TEDI.id}`,
				},
			},
		);
		assert.equal(run.response.status, serviceBinding ? 200 : 403);
		assert.deepEqual(
			run.doNames,
			serviceBinding ? [EDGE_TEDI.isolateAgentId] : [],
		);
	}
	const undesignated = await edgeFetch(
		tediRequest(path, { method: "POST", body: "{}", serviceBinding: true }),
		{ env: { [designation]: `${EDGE_TEDI.organizationId}:other-tedi` } },
	);
	assert.equal(undesignated.response.status, 404);
	assert.deepEqual(undesignated.doNames, []);
}

// --- trusted service-binding callers keep their raw internal paths ---
// packages/provisioning (apps/api) and apps/mcp call these through the tedi
// binding with the service-binding marker and the literal `/__internal/*` path.
for (const route of [
	"/__internal/cm-session/authorize",
	"/__internal/cm-session/revoke",
	"/__internal/repo-commit/drain",
	"/__internal/browser/takeover-status",
	"/__internal/fanout-slots?parent_run_id=run-1&limit=2",
]) {
	const run = await edgeFetch(
		tediRequest(route, {
			method: "POST",
			serviceBinding: true,
			headers: { "Content-Type": "application/json" },
			body: "{}",
		}),
	);
	assert.equal(run.response.status, 200, route);
	assert.deepEqual(run.doNames, [EDGE_TEDI.isolateAgentId]);
	const [toDo] = run.forwarded;
	assert.ok(toDo, route);
	const expected = new URL(`https://x${route}`);
	const toDoUrl = new URL(toDo.url);
	assert.equal(toDoUrl.pathname, expected.pathname);
	assert.equal(toDoUrl.search, expected.search);
	assert.equal(toDo.headers.get("X-Service-Binding"), "true");
	assert.equal(toDo.headers.get("X-Tedi-Id"), EDGE_TEDI.id);
	assert.equal(toDo.headers.get("X-Tedi-Slug"), EDGE_TEDI.slug);
}

// --- ordinary public traffic is untouched ---
{
	const run = await edgeFetch(tediRequest("/api/status"));
	assert.equal(run.response.status, 200);
}

// --- an untrusted caller's marker never travels on to the DO ---
// The DO trusts the marker on its own `/__internal/*` dispatch, so the edge
// drops every spelling an external caller sent before forwarding.
for (const value of ["1", "TRUE", "yes"]) {
	const run = await edgeFetch(
		tediRequest("/internal-notes", {
			headers: { ...FORGED_HEADERS, "X-Service-Binding": value },
		}),
	);
	assert.equal(run.response.status, 200);
	assert.equal(new URL(run.forwarded[0]!.url).pathname, "/internal-notes");
	assert.equal(run.forwarded[0]!.headers.get("X-Service-Binding"), null, value);
}
