import assert from "node:assert/strict";
import type { DelegationCapabilityPlan } from "@tedix/api-contract/schemas/kernel-delegation";
import {
	buildCodeModeResultHandle,
	type CodeModeResultPageInput,
	readCodeModeResultPage,
	serializeCodeModeResultForHandle,
} from "@tedix/tedi-codemode-core/bounded-result";
import {
	assertNativeResearchCheckout,
	compactToolSchema,
	preflightDelegationTools,
	TOOL_SCHEMA_CHAR_CAP,
} from "./delegation-preflight";

const row = {
	callable: "work.add_work_item_comment",
	authorized: true,
	parameters: { type: "object", required: ["id", "body"] },
};
const plan: DelegationCapabilityPlan = {
	version: "delegation-capabilities.v1",
	allowedToolIds: [row.callable],
	requiredCapabilities: ["work.comment"],
	missingCapabilities: [],
	urls: [],
	outputIds: [],
};
const nativePlan = {
	...plan,
	allowedToolIds: ["read_steward_work", "complete_steward_work"],
	requiredCapabilities: [],
};
async function unexpectedDiscovery(): Promise<never> {
	throw new Error("Discovery must not run");
}
for (const localPlan of [undefined, nativePlan]) {
	assert.deepEqual(
		await preflightDelegationTools(localPlan, unexpectedDiscovery),
		[],
	);
}
await assert.rejects(
	preflightDelegationTools(
		{ ...plan, missingCapabilities: ["work.comment"] },
		unexpectedDiscovery,
	),
	/missing capabilities/,
);
await assert.rejects(
	preflightDelegationTools(
		{ ...plan, allowedToolIds: ["read_steward_work", row.callable] },
		async () => [
			{ ...row, authorized: false, missingScopes: ["mcp:work.write"] },
		],
	),
	/unavailable or unauthorized.*mcp:work.write.*No scopes were added/,
);

for (const result of [
	JSON.stringify([row]),
	{ result: { 0: row, length: 1 } },
]) {
	const [schema] = await preflightDelegationTools(plan, async () => result);
	assert.deepEqual(JSON.parse(schema!), {
		callable: row.callable,
		parameters: row.parameters,
	});
}
for (const result of [
	{ __tedix_truncated: true, result: [row] },
	{ 1: row, length: 1 },
]) {
	await assert.rejects(
		preflightDelegationTools(plan, async () => result),
		/tool authority could not be verified/,
	);
}

function executeDiscovery(code: string, discover: object): Promise<unknown> {
	return new Function("discover", `return (${code})()`)(discover);
}

// A large catalog description must not consume the budget for authority rows.
await preflightDelegationTools(plan, async (code) => {
	const result = await executeDiscovery(code, {
		describe: async () => ({ ...row, description: "x".repeat(24_000) }),
	});
	assert.ok(JSON.stringify(result).length < 24_000);
	return result;
});
await assert.rejects(
	preflightDelegationTools(plan, (code) =>
		executeDiscovery(code, {
			describe: async () => ({ ...row, requiresEmbeddedSession: true }),
		}),
	),
	/only through the provider's embedded assistant.*no rounds were run/,
);

const repositoryPlan = { ...plan, requiredCapabilities: ["repository.read"] };
const scratchPlan = {
	...repositoryPlan,
	allowedToolIds: ["clone_repo", "repo_load"],
};
const shell = { ready: true, preparation: "shell" };
assertNativeResearchCheckout(plan, shell);
assertNativeResearchCheckout(scratchPlan, undefined);
assertNativeResearchCheckout(repositoryPlan, {
	ready: true,
	preparation: "repository",
});
assert.throws(
	() => assertNativeResearchCheckout(repositoryPlan, undefined),
	/empty or unready.*too_large_for_native/,
);
// Once selected, a computer cannot fall back to the plan's scratch tools.
for (const environment of [
	shell,
	{ ready: false, preparation: "repository" },
]) {
	assert.throws(
		() => assertNativeResearchCheckout(scratchPlan, environment),
		/empty or unready/,
	);
}

const catalogGap = `Callable "${row.callable}" is not exposed in the current gateway catalog`;
const transientFailures = [
	catalogGap,
	"Stateless MCP tools/call failed (503): Service Unavailable",
	'MCP tool error: {"error":"tedi_validation_unavailable"}',
];
await preflightDelegationTools(plan, async () => {
	const failure = transientFailures.shift();
	if (failure) throw new Error(failure);
	return [row];
}, [0, 0, 0]);

let catalogReads = 0;
await assert.rejects(
	preflightDelegationTools(plan, async () => {
		catalogReads++;
		throw new Error(catalogGap);
	}, [0, 0]),
	/^Error: Delegation preflight failed: .*not exposed in the current gateway catalog/,
);
assert.equal(
	catalogReads,
	3,
	"a persistent catalog gap uses only the retry budget",
);
for (const reason of [
	"FORBIDDEN: validation request timed out",
	"No assigned MCP servers connected",
]) {
	let firstRead = true;
	await assert.rejects(
		preflightDelegationTools(plan, async () => {
			if (!firstRead) return [row];
			firstRead = false;
			throw new Error(reason);
		}, [0]),
		{ message: new RegExp(`^Delegation preflight failed: .*${reason}`) },
	);
}

// Replay an over-budget discovery result using the gateway's real handle and pages.
const draftPlan = {
	...plan,
	allowedToolIds: ["docs.create_document", row.callable],
};
const handle = "stored-discovery";
function storedDiscovery(authorized: boolean) {
	const rows = draftPlan.allowedToolIds.map((callable) => ({
		...row,
		callable,
		authorized,
		parameters: { ...row.parameters, description: '"schema" '.repeat(1_500) },
	}));
	const stored = serializeCodeModeResultForHandle(rows);
	const envelope = buildCodeModeResultHandle(rows, stored, {
		handle,
		expiresAt: "2026-10-26T13:00:00.000Z",
	});
	return {
		envelope,
		readPage: (input: CodeModeResultPageInput & { handle: string }) => {
			assert.equal(input.handle, handle);
			return {
				result: JSON.stringify(readCodeModeResultPage(handle, stored, input)),
			};
		},
	};
}
const stored = storedDiscovery(true);
let firstPage = true;
const paged = await preflightDelegationTools(
	draftPlan,
	async (code) => {
		if (code.includes("discover.describe")) return stored.envelope;
		if (firstPage) {
			firstPage = false;
			throw new Error("fetch failed");
		}
		return executeDiscovery(code, { read_result: stored.readPage });
	},
	[0],
);
assert.deepEqual(
	paged.map((schema) => JSON.parse(schema).callable),
	draftPlan.allowedToolIds,
);

const denied = storedDiscovery(false);
await assert.rejects(
	preflightDelegationTools(draftPlan, (code) =>
		code.includes("discover.describe")
			? Promise.resolve(denied.envelope)
			: executeDiscovery(code, { read_result: denied.readPage }),
	),
	/docs\.create_document is unavailable or unauthorized/,
);
await assert.rejects(
	preflightDelegationTools(draftPlan, async (code) => {
		if (code.includes("discover.describe")) return stored.envelope;
		throw new Error("Result handle expired");
	}),
	/^Error: Delegation preflight failed: tool authority result could not be read \(Result handle expired\)/,
);
for (const page of [
	{ ...stored.envelope, value: [row], complete: true },
	{ __tedix_truncated: true, preview: "[" },
	{ handle, text: "[", nextOffset: 0 },
]) {
	await assert.rejects(
		preflightDelegationTools(plan, async (code) =>
			code.includes("discover.describe") ? stored.envelope : page,
		),
		/tool authority could not be verified/,
	);
}

// The prompt receives a usable schema even when discovery returns an oversized one.
const content = { type: "string" };
const [compacted] = await preflightDelegationTools(plan, async () => [
	{
		...row,
		parameters: {
			...row.parameters,
			properties: {
				content: { ...content, description: "schema ".repeat(3_000) },
			},
		},
	},
]);
assert.ok(compacted!.length <= TOOL_SCHEMA_CHAR_CAP);
assert.deepEqual(JSON.parse(compacted!).parameters, {
	...row.parameters,
	properties: { content },
});

// A wide schema needs more than annotation removal; preserve the way to look it up.
const wideProperties = Object.fromEntries(
	Array.from({ length: 400 }, (_, index) => [
		`field${index}`,
		{
			type: "string",
			enum: Array.from({ length: 20 }, (_, value) => `value${value}`),
		},
	]),
);
const fallback = compactToolSchema(row.callable, {
	type: "object",
	required: ["field0"],
	properties: wideProperties,
});
assert.ok(fallback.length <= TOOL_SCHEMA_CHAR_CAP);
const { parameters } = JSON.parse(fallback);
assert.deepEqual(parameters.required, ["field0"]);
assert.equal(parameters.properties.field0.type, "string");
assert.match(parameters.note, /tedix_mcp_search_tools/);
