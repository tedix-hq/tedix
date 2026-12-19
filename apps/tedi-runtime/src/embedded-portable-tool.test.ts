import assert from "node:assert/strict";

const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
const turnOrder: string[] = [];
mock.module("./mcp-client-runtime", () => ({
	AgentMcpRuntime: class {
		async ensureSynced() {}

		bindTurn() {
			turnOrder.push("bind");
		}

		async executeTool(
			_tool: string,
			{ callable, args }: { callable: string; args: Record<string, unknown> },
		) {
			const result = await execute(callable, args);
			turnOrder.push(`${callable} settled`);
			return { result };
		}

		clearTurn() {
			turnOrder.push("clear");
		}
	},
}));
mock.module("./platform-client-factory", () => ({
	resolveBrainBridgePlatformClient: async () => ({}),
}));

const {
	bindEmbeddedPortableTenantArgs,
	executeEmbeddedPortableCall,
	executeEmbeddedPortableTool,
} = await import("./embedded-portable-tool");

const authority = {
	hostTenantNamespace: "acme_staging",
	hostTenantArgument: "companyId",
	hostOrganizationId: "signed-company",
	hostUserId: "user-1",
	hostUserLabel: "Owner",
	hostRole: "owner",
	sessionKey: "session-1",
	allowedCallables: [
		"acme_staging.get_order",
		"work.list_work_items",
		"work.list_work_item_events",
		"work.add_work_item_comment",
	],
};

assert.deepEqual(
	bindEmbeddedPortableTenantArgs(
		"acme_staging.get_order",
		{ orderId: "42", companyId: "attacker-company" },
		authority,
	),
	{ orderId: "42", companyId: "signed-company" },
);
assert.deepEqual(
	bindEmbeddedPortableTenantArgs(
		"organizations.get_features",
		{},
		{
			hostTenantNamespace: "organizations",
			hostTenantArgument: "organizationId",
			hostOrganizationId: "signed-org",
		},
	),
	{ organizationId: "signed-org" },
);
assert.deepEqual(
	bindEmbeddedPortableTenantArgs(
		"acme_staging_extra.get_order",
		{ orderId: "42" },
		authority,
	),
	{ orderId: "42" },
);

const privateRows = Array.from({ length: 101 }, (_, index) => ({
	id: `private-work-${index}`,
	metadata: { customerVisible: false },
}));
// Visible rows follow a full private page and are followed by more private
// rows than the scan can reach.
const workRows = [
	{
		id: "delegation",
		provenance: { source: "kernelRuntime.directDelegation" },
	},
	{
		id: "home-delegation",
		metadata: { purposeContext: "transitional_home_exception" },
	},
	{
		id: "tedi-task",
		metadata: { purposeContext: "transitional_task_intent_exception" },
	},
	...privateRows.slice(0, 22),
	{
		id: "customer-work",
		title: "Prepare customer delivery",
		metadata: {
			customerVisible: true,
			hostDeepLink: "/m/orders/42",
			agentSession: "must-not-leak",
		},
		provenance: { source: "private-source" },
		sourceSessionKey: "private-session",
	},
	{
		id: "prefix-lookalike",
		metadata: { purposeContext: "transitional_customer" },
	},
	...privateRows.slice(22),
];

const commentArgs = {
	id: "customer-work",
	body: "Published",
	metadata: { embeddedActor: "forged" },
};
let comments = 0;
const execute = async (callable: string, args: Record<string, unknown>) => {
	if (callable === "work.list_work_items") {
		assert.ok(!("organizationId" in args) && !("orgId" in args));
		if (typeof args.idPrefix === "string") {
			return { data: workRows.filter(({ id }) => id === args.idPrefix) };
		}
		const offset = Number(args.offset) || 0;
		const data = workRows.slice(offset, offset + Number(args.limit));
		return { content: [{ type: "text", text: JSON.stringify({ data }) }] };
	}
	assert.equal(callable, "work.add_work_item_comment");
	comments++;
	assert.deepEqual(args, {
		...commentArgs,
		metadata: {
			embeddedActor: {
				hostOrganizationId: "signed-company",
				hostUserId: "user-1",
				hostUserLabel: "Owner",
				hostRole: "owner",
			},
		},
	});
	return { changed: true };
};

type WorkResult = ReturnType<
	typeof import("./embedded-portable-tool").projectEmbeddedCustomerWorkResult
>;

const listWork = (args: Record<string, unknown>) =>
	executeEmbeddedPortableCall({
		callable: "work.list_work_items",
		args,
		authority,
		execute,
	}) as Promise<WorkResult>;

const page = await listWork({
	limit: 1,
	organizationId: "forged-org",
	orgId: "forged-org-alias",
});
assert.deepEqual(
	page.data.map(({ id }) => id),
	["customer-work"],
);
assert.deepEqual(page.pagination, { total: 2, hasMore: true });
assert.equal(page.data[0]?.metadata.hostDeepLink, "/m/orders/42");
assert.doesNotMatch(
	JSON.stringify(page),
	/private-source|private-session|must-not-leak/,
);
const nextPage = await listWork({ limit: 1, offset: 1 });
assert.deepEqual(
	nextPage.data.map(({ id }) => id),
	["prefix-lookalike"],
);
assert.deepEqual(nextPage.pagination, { total: 2, hasMore: false });
assert.deepEqual(await listWork({ limit: 1, offset: 2 }), {
	data: [],
	pagination: { total: 2, hasMore: false },
});

const events = (await executeEmbeddedPortableCall({
	callable: "work.list_work_item_events",
	args: { id: "customer-work" },
	authority,
	execute,
})) as WorkResult;
assert.deepEqual(
	events.data.map(({ id }) => id),
	["customer-work"],
);

const toolContext = {
	env: {} as Cloudflare.Env,
	tediId: "tedi-1",
	orgId: "org-1",
	authority,
};

await assert.rejects(
	executeEmbeddedPortableTool({
		...toolContext,
		callable: "acme_staging.delete_order",
		args: { orderId: "42" },
	}),
	/not admitted/,
);
await assert.rejects(
	executeEmbeddedPortableTool({
		...toolContext,
		callable: "work.add_work_item_comment",
		args: { id: "delegation", body: "Do not publish" },
	}),
	/not customer-visible/,
);
await assert.rejects(
	executeEmbeddedPortableTool({
		...toolContext,
		authority: { ...authority, hostRole: "viewer" },
		callable: "work.add_work_item_comment",
		args: commentArgs,
	}),
	/not allowed/,
);
assert.equal(comments, 0);

turnOrder.length = 0;
assert.deepEqual(
	await executeEmbeddedPortableTool({
		...toolContext,
		callable: "work.add_work_item_comment",
		args: commentArgs,
	}),
	{ changed: true },
);
assert.deepEqual(turnOrder, [
	"bind",
	"work.list_work_items settled",
	"work.add_work_item_comment settled",
	"clear",
]);
