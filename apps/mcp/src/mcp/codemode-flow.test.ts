import { describe, expect, it, vi } from "vite-plus/test";
import type { NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import { buildFlowProvider } from "./codemode-flow";

function makeGroups() {
	const record = vi.fn(async () => ({ entry: { id: "skill-1" } }));
	const dispatch = vi.fn(async () => ({}));
	const groups = new Map<string, NamespaceGroup>();
	groups.set("skills", {
		fns: { record_skills: record },
		schemas: {},
	});
	groups.set("cto", {
		fns: {
			run_skill_workflow: dispatch,
			list_skill_workflow_history: dispatch,
		},
		schemas: {},
	});
	return { groups, record, dispatch };
}

function tools(
	groups: Map<string, NamespaceGroup>,
	authorize?: Parameters<typeof buildFlowProvider>[1],
) {
	return buildFlowProvider(groups, authorize).tools as Record<
		string,
		{ execute: (input: unknown) => Promise<unknown> }
	>;
}

const SOURCE =
	"export default { async run(event, step, env) { return { ok: true }; } };";

it.each([
	{ action: "run", denied: "run_skill_workflow", input: { source: SOURCE } },
	{ action: "list", denied: "list_skill_workflow_history", input: {} },
])(
	"flow.$action checks authorization before recording or dispatching",
	async ({ action, denied, input }) => {
		const { groups, record, dispatch } = makeGroups();
		const flow = tools(groups, (namespace, tool) => {
			if (namespace === "cto" && tool === denied)
				throw new Error("access denied");
		});
		await expect(flow[action]!.execute(input)).rejects.toThrow("access denied");
		expect(record).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
	},
);

it("cancels and reads a run owned by a different tedi through the skills tools", async () => {
	const { groups, dispatch } = makeGroups();
	const runId = "run-on-another-tedi";
	let status = "running";
	const cancel = vi.fn(async () => {
		status = "canceled";
		return { runId, status };
	});
	groups.get("skills")!.fns.run_workflow_status = async () => ({ status });
	groups.get("skills")!.fns.run_workflow_cancel = cancel;
	groups.get("cto")!.fns.get_skill_workflow_status = dispatch;
	groups.get("cto")!.fns.cancel_skill_workflow = dispatch;
	const authorize = vi.fn();
	const flow = tools(groups, authorize);

	await expect(flow.status!.execute({ runId })).resolves.toMatchObject({
		status: "running",
	});
	await expect(
		flow.cancel!.execute({ runId, reason: "Stop test run" }),
	).resolves.toEqual({ runId, status: "canceled" });
	expect(authorize).toHaveBeenCalledWith("skills", "run_workflow_cancel");
	expect(cancel).toHaveBeenCalledExactlyOnceWith({
		runId,
		confirmDestructive: true,
		reason: "Stop test run",
	});
	await expect(flow.status!.execute({ runId })).resolves.toMatchObject({
		status: "canceled",
	});
	expect(dispatch).not.toHaveBeenCalled();
});

const DAY_INPUTS = {
	type: "object",
	properties: {
		day: { type: "string" },
		limit: { type: "number", default: 5 },
	},
	required: ["day"],
};

/** A skills library holding saved flows and one ordinary skill. */
function savedFlowGroups() {
	const entries = [
		{
			id: "flow-1",
			title: "Daily Digest",
			tags: ["code-saved"],
			inputSchema: DAY_INPUTS,
		},
		{ id: "skill-2", title: "daily digest", tags: [], inputSchema: null },
		{ id: "flow-3", title: "Weekly sweep", tags: ["code-saved"] },
	];
	const { groups } = makeGroups();
	const skills = groups.get("skills")!;
	// The summary listing nulls inputSchema, like the live handler.
	skills.fns.list_skills_by_org = async () => ({
		entries: entries.map((entry) => ({ ...entry, inputSchema: null })),
		total: entries.length,
	});
	skills.fns.get_skills = async (args) => ({
		entry: entries.find((entry) => entry.id === args.id) ?? null,
	});
	const archive = vi.fn(async () => ({
		defined: true,
		code: "FORBIDDEN",
		status: 403,
		message: "archive denied",
	}));
	skills.fns.archive_skill = archive;
	return { groups, archive };
}

describe("saved flows", () => {
	it("rejects an invalid params schema before recording a draft and forwards a valid schema", async () => {
		const { groups, record } = makeGroups();
		const save = tools(groups).save!;
		const input = { name: "Daily Digest", source: SOURCE };

		await expect(
			save.execute({ ...input, inputs: { type: "array" } }),
		).rejects.toThrow(/inputs/);
		expect(record).not.toHaveBeenCalled();

		await save.execute({ ...input, inputs: DAY_INPUTS });
		expect(record).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				inputSchema: DAY_INPUTS,
				tags: ["code-saved"],
			}),
		);
	});

	it("lists only saved flows and includes schemas from full skill reads", async () => {
		const { groups } = savedFlowGroups();
		await expect(tools(groups).saved!.execute({})).resolves.toMatchObject({
			flows: [
				{ skillId: "flow-1", inputs: DAY_INPUTS },
				{ skillId: "flow-3", inputs: null },
			],
			truncated: false,
		});
	});

	it("refuses removal by a caller without access, and never archives an ordinary skill", async () => {
		const { groups, archive } = savedFlowGroups();
		const remove = tools(groups).remove!;
		await expect(remove.execute({ skillId: "skill-2" })).rejects.toThrow(
			/skill-2/,
		);
		expect(archive).not.toHaveBeenCalled();
		await expect(remove.execute({ name: "Weekly sweep" })).rejects.toThrow(
			"archive denied",
		);
	});
});
