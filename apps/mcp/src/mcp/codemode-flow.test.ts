import { describe, expect, it } from "vite-plus/test";
import type { NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import { buildFlowProvider } from "./codemode-flow";

function makeGroups(
	overrides: {
		record?: (args: Record<string, unknown>) => Promise<unknown>;
		run?: (args: Record<string, unknown>) => Promise<unknown>;
		status?: (args: Record<string, unknown>) => Promise<unknown>;
		inspect?: (args: Record<string, unknown>) => Promise<unknown>;
		list?: (args: Record<string, unknown>) => Promise<unknown>;
	} = {},
) {
	const calls: Array<{ callable: string; args: Record<string, unknown> }> = [];
	const groups = new Map<string, NamespaceGroup>();
	const track =
		(
			callable: string,
			impl?: (args: Record<string, unknown>) => Promise<unknown>,
		) =>
		async (args: Record<string, unknown>) => {
			calls.push({ callable, args });
			return impl ? impl(args) : {};
		};
	groups.set("skills", {
		fns: {
			record_skills: track(
				"skills.record_skills",
				overrides.record ?? (async () => ({ entry: { id: "skill-1" } })),
			),
		},
		schemas: {},
	});
	groups.set("cto", {
		fns: {
			run_skill_workflow: track(
				"cto.run_skill_workflow",
				overrides.run ?? (async () => ({ runId: "run-1" })),
			),
			get_skill_workflow_status: track(
				"cto.get_skill_workflow_status",
				overrides.status ??
					(async () => ({
						status: "completed",
						skillId: "11111111-1111-4111-8111-111111111111",
						skillRevision: 3,
						workItemId: null,
						result: { count: 3 },
						durationMs: 1200,
					})),
			),
			inspect_skill_workflow_run: track(
				"cto.inspect_skill_workflow_run",
				overrides.inspect ?? (async () => ({ steps: [] })),
			),
			list_skill_workflow_history: track(
				"cto.list_skill_workflow_history",
				overrides.list ?? (async () => ({ runs: [] })),
			),
			start_work_item_watch: track("cto.start_work_item_watch", async () => ({
				runId: "watch-run-1",
				status: "queued",
			})),
		},
		schemas: {},
	});
	return { groups, calls };
}

function tools(groups: Map<string, NamespaceGroup>) {
	return buildFlowProvider(groups).tools as Record<
		string,
		{ execute: (input: unknown) => Promise<unknown> }
	>;
}

const SOURCE =
	"export default { async run(event, step, env) { return { ok: true }; } };";

describe("flow.run", () => {
	it("checks caller runner authorization before recording a source draft", async () => {
		const { groups, calls } = makeGroups();
		const provider = buildFlowProvider(groups, (namespace) => {
			if (namespace === "cto") throw new Error("runner not authorized");
		});
		const run = (
			provider.tools as Record<
				string,
				{ execute: (input: unknown) => Promise<unknown> }
			>
		).run!;
		await expect(run.execute({ source: SOURCE })).rejects.toThrow(
			"runner not authorized",
		);
		expect(calls).toEqual([]);
	});
});

describe("flow.list", () => {
	it("checks caller authorization before reading run history", async () => {
		const { groups, calls } = makeGroups();
		const provider = buildFlowProvider(groups, (namespace, tool) => {
			if (namespace === "cto" && tool === "list_skill_workflow_history")
				throw new Error("history not authorized");
		});
		const list = (
			provider.tools as Record<
				string,
				{ execute: (input: unknown) => Promise<unknown> }
			>
		).list!;
		await expect(list.execute({})).rejects.toThrow("history not authorized");
		expect(calls).toEqual([]);
	});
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
function savedFlowGroups(
	options: {
		archive?: (args: Record<string, unknown>) => Promise<unknown>;
		run?: (args: Record<string, unknown>) => Promise<unknown>;
	} = {},
) {
	const entries = [
		{
			id: "flow-1",
			title: "Daily Digest",
			slug: "daily-digest",
			tags: ["code-saved"],
			revision: 1,
			lifecycleState: "draft",
			inputSchema: DAY_INPUTS,
		},
		{ id: "skill-2", title: "daily digest", tags: [], inputSchema: null },
		{ id: "flow-3", title: "Weekly sweep", tags: ["code-saved"] },
	];
	const { groups, calls } = makeGroups({ run: options.run });
	const skills = groups.get("skills")!;
	const track =
		(callable: string, impl: (args: Record<string, unknown>) => unknown) =>
		async (args: Record<string, unknown>) => {
			calls.push({ callable, args });
			return impl(args);
		};
	// The summary listing nulls inputSchema, like the live handler.
	skills.fns.list_skills_by_org = track("skills.list_skills_by_org", () => ({
		entries: entries.map((entry) => ({ ...entry, inputSchema: null })),
		total: entries.length,
	}));
	skills.fns.get_skills = track("skills.get_skills", (args) => ({
		entry: entries.find((entry) => entry.id === args.id) ?? null,
		usedBy: [],
	}));
	skills.fns.archive_skill = track(
		"skills.archive_skill",
		options.archive ??
			(() => ({ entry: { id: "flow-1", lifecycleState: "archived" } })),
	);
	return { groups, calls };
}

describe("saved flows", () => {
	it("rejects an invalid params schema before recording a draft and forwards a valid schema", async () => {
		const { groups, calls } = makeGroups();
		const save = tools(groups).save!;
		const input = { name: "Daily Digest", source: SOURCE };

		await expect(
			save.execute({ ...input, inputs: { type: "array" } }),
		).rejects.toThrow("flow.save requires `inputs` to be a JSON Schema object");
		expect(calls).toEqual([]);

		await save.execute({ ...input, inputs: DAY_INPUTS });
		expect(calls).toMatchObject([
			{
				callable: "skills.record_skills",
				args: { inputSchema: DAY_INPUTS, tags: ["code-saved"] },
			},
		]);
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
		const forbidden = savedFlowGroups({
			archive: async () => ({
				defined: true,
				code: "FORBIDDEN",
				status: 403,
				message:
					"Archiving a skill requires a current active organization owner or admin membership",
			}),
		});
		await expect(
			tools(forbidden.groups).remove!.execute({ name: "Weekly sweep" }),
		).rejects.toThrow(
			"flow.remove refused: Archiving a skill requires a current active organization owner or admin membership",
		);

		const { groups, calls } = savedFlowGroups();
		await expect(
			tools(groups).remove!.execute({ skillId: "skill-2" }),
		).rejects.toThrow(/skill-2 is not a saved flow/);
		expect(calls.map((call) => call.callable)).not.toContain(
			"skills.archive_skill",
		);
	});
});
