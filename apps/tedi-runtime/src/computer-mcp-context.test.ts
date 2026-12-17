import assert from "node:assert/strict";
import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { computerMcpContext as resolveContext } from "./computer-mcp-context";
import {
	encodeTediMcpCaller,
	TEDI_MCP_AUTH_CONTEXT_HEADER,
} from "./mcp-authorization";
const computerMcpContext = (request: Request) =>
	resolveContext(request, { kind: "operator", key: "direct-control" });
const request = (meta: unknown) =>
	new Request("https://tedi/mcp", {
		method: "POST",
		body: JSON.stringify({ params: { _meta: meta } }),
	});
const a = await computerMcpContext(
	request({
		"io.tedix/kernelRunId": "   run-a   ",
		"io.tedix/workItemId": "   work-a   ",
	}),
);
assert.deepEqual(a.scope, { kind: "delegated-run", key: "work-a" });
assert.deepEqual(a.turnContext, {
	runId: "run-a",
	conversationId: "mcp-run:run-a",
	workItemId: "work-a",
});
assert.deepEqual(
	a.scope,
	(
		await computerMcpContext(
			request({
				"io.tedix/kernelRunId": "run-b",
				"io.tedix/workItemId": "work-a",
			}),
		)
	).scope,
);
await assert.rejects(
	computerMcpContext(request({ "io.tedix/workItemId": "work-a" })),
	/run ID/,
);
assert.equal((await computerMcpContext(request({}))).scope.kind, "operator");

const oversized = request({
	"io.tedix/kernelRunId": "run-oversized",
	"io.tedix/workItemId": "work-oversized",
	padding: "x".repeat(MCP_REQUEST_BODY_MAX_BYTES),
});
assert.equal(oversized.headers.has("content-length"), false);
assert.deepEqual(await computerMcpContext(oversized), {
	scope: { kind: "operator", key: "direct-control" },
	turnContext: null,
});
assert.equal(oversized.bodyUsed, false);

// The skill-runtime bridge carries a Work Item without a kernel run. Its
// authenticated workflow header must keep artifact and other MCP calls alive.
const skillRequest = request({ "io.tedix/workItemId": "work-skill" });
skillRequest.headers.set("X-Tedix-Skill-Run-Id", "skill-run-a");
await assert.rejects(computerMcpContext(skillRequest), /run ID/);
skillRequest.headers.set(
	TEDI_MCP_AUTH_CONTEXT_HEADER,
	encodeTediMcpCaller({
		method: "jwt",
		principalId: "user-a",
		principalType: "user",
		scopes: [],
	}),
);
await assert.rejects(computerMcpContext(skillRequest), /run ID/);
skillRequest.headers.set(
	TEDI_MCP_AUTH_CONTEXT_HEADER,
	encodeTediMcpCaller({
		method: "service",
		principalId: "gateway",
		principalType: "service",
		scopes: [],
	}),
);
const skill = await computerMcpContext(skillRequest);
assert.deepEqual(skill.scope, { kind: "delegated-run", key: "work-skill" });
assert.equal(skill.turnContext?.runId, "skill-run-a");
assert.equal(skill.turnContext?.workItemId, "work-skill");
skillRequest.headers.set("X-Tedix-Skill-Run-Id", "   ");
await assert.rejects(computerMcpContext(skillRequest), /run ID/);
