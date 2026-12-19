import assert from "node:assert/strict";
import { asSchema } from "ai";
import { RpcCallError } from "@tedix/api-client/internal";
import { delegatedCloseoutProjects } from "@tedix/api-contract/utils/delegated-work-closeout";
import type { PlatformClient } from "./brain/platform-client";
import type { StewardWorkInput } from "./brain/platform-client-work";
import { delegatedWorkTools } from "./delegated-work-tools";

const project = "11111111-1111-4111-8111-111111111111";
const targetId = "22222222-2222-4222-8222-222222222222";
const otherTargetId = "33333333-3333-4333-8333-333333333333";
const scope = { homeRunId: "home", runId: "run", linkedWorkItemId: "linked" };
const options = { toolCallId: "call", messages: [], context: {} };
const target = {
	id: targetId,
	expectedWorkItemVersion: 2,
	repositoryTargetId: "fixture-repo",
};

function toolsFor(
	platform: object | null,
	stewardCloseoutTargets?: NonNullable<
		Parameters<typeof delegatedWorkTools>[0]["stewardCloseoutTargets"]
	>,
) {
	return delegatedWorkTools({
		...scope,
		stewardCloseoutTargets,
		getPlatform: async () => platform as PlatformClient | null,
	});
}

// Quoted instructions and appended context cannot authorize project writes.
const request = `Work backlog hygiene in project ${project}: Mark each completed with a closing comment.`;
for (const denied of [
	request.replace("Mark", "Do not mark"),
	`Explain this quoted task:\n> ${request}`,
	`Explain this code:\n\`\`\`\n${request}\n\`\`\``,
	`Read Work history. Brief: ${request}`,
	`Read Work history.\n\nLocal terminal context:\n- cwd: ${request}`,
	request.replace(` in project ${project}`, ""),
]) {
	assert.deepEqual(delegatedCloseoutProjects(denied), [], denied);
}

const closeout = { id: targetId, sha: "a".repeat(40) };
let submittedCloseout: unknown;
const fallback = toolsFor({
	async closeoutDelegatedWorkItem(
		input: Parameters<PlatformClient["closeoutDelegatedWorkItem"]>[0],
	) {
		submittedCloseout = input;
	},
});
assert.equal(fallback.complete_steward_work, undefined);
assert.equal(fallback.close_completed_work_item.needsApproval, true);
await fallback.close_completed_work_item.execute(closeout, options);
assert.deepEqual(submittedCloseout, { ...closeout, ...scope });
await assert.rejects(
	async () =>
		toolsFor(null).close_completed_work_item.execute(closeout, options),
	/platform identity/,
);

const reads: StewardWorkInput[] = [];
const writes: string[] = [];
const rejection = new RpcCallError(
	"workItems/complete",
	403,
	JSON.stringify({
		message:
			"A registered delivery target is unavailable. Authorization: Bearer private-token-value",
		privateDiagnostic: "body-only-secret",
	}),
	"Forbidden",
	new Error("private-cause"),
);
const receipt = {
	id: `home:steward-closeout:${targetId}:v2`,
	workItemId: targetId,
	metadata: {
		source: "native-steward-closeout.v1",
		homeRunId: scope.homeRunId,
		childRunId: scope.runId,
		linkedWorkItemId: scope.linkedWorkItemId,
		targetWorkItemVersion: 2,
	},
};

let inspection = {
	workItem: { id: targetId, disposition: "accepted", version: 2 },
	comments: [] as (typeof receipt)[],
	latestAttempt: null,
};
let inspectionError: Error | undefined;
const platform = {
	async inspectStewardWork(bound: StewardWorkInput) {
		reads.push(bound);
		if (bound.id === otherTargetId) {
			return {
				...inspection,
				workItem: { id: otherTargetId, disposition: "accepted", version: 2 },
			};
		}
		if (inspectionError) throw inspectionError;
		return inspection;
	},
	async completeStewardWork({ id }: StewardWorkInput) {
		writes.push(id);
		if (id === targetId) throw rejection;
		return { id };
	},
};
const approvedTarget = { ...target };
const steward = toolsFor(platform, [
	approvedTarget,
	{ ...target, id: otherTargetId },
]);
const { read_steward_work: read, complete_steward_work: complete } = steward;
assert.ok(read && complete);
assert.equal(complete.needsApproval, true);
assert.equal(
	(await asSchema(complete.inputSchema).validate!(closeout)).success,
	false,
);

approvedTarget.expectedWorkItemVersion = 99;
await read.execute({ id: targetId }, options);
for (const tool of [read, complete]) {
	await assert.rejects(
		async () => tool.execute({ id: project }, options),
		/approved steward target/,
	);
}
const boundTarget = {
	id: targetId,
	nativeStewardCloseout: { ...scope, expectedWorkItemVersion: 2 },
};
assert.deepEqual(
	reads,
	[boundTarget],
	"only the approved snapshot can reach the API",
);

inspectionError = rejection;
const blocked = await complete.execute({ id: targetId }, options);
assert.ok("status" in blocked);
assert.equal(blocked.status, "blocked");
assert.match(
	blocked.message,
	/No completion was sent.*registered delivery target/,
);
const privateDetails = /private-token-value|body-only-secret|private-cause/;
assert.doesNotMatch(blocked.message, privateDetails);
assert.deepEqual(writes, []);

inspectionError = undefined;
const uncertain = await complete.execute({ id: targetId }, options);
assert.ok("status" in uncertain);
assert.equal(uncertain.status, "unknown");
assert.match(
	uncertain.message,
	/may have committed.*registered delivery target/,
);
assert.doesNotMatch(uncertain.message, privateDetails);

// A failed readback, another run's receipt, and later Work all leave the write uncertain.
const completed = { id: targetId, disposition: "completed", version: 3 };
for (const stale of [
	new Error("read unavailable"),
	{
		...inspection,
		workItem: completed,
		comments: [
			{ ...receipt, metadata: { ...receipt.metadata, childRunId: "other" } },
		],
	},
	{
		...inspection,
		workItem: { ...completed, version: 4 },
		comments: [receipt],
	},
]) {
	inspectionError = stale instanceof Error ? stale : undefined;
	if (!(stale instanceof Error)) inspection = stale;
	const result = await complete.execute({ id: targetId }, options);
	assert.ok("status" in result);
	assert.equal(result.status, "unknown");
}
await complete.execute({ id: otherTargetId }, options);

inspection = { ...inspection, workItem: completed, comments: [receipt] };
const restarted = toolsFor(platform, [target]).complete_steward_work!;
for (const tool of [complete, restarted]) {
	assert.deepEqual(await tool.execute({ id: targetId }, options), completed);
}
assert.deepEqual(
	writes,
	[targetId, otherTargetId],
	"readback never resends or locks other targets",
);
