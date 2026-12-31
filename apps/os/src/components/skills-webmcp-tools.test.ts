// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const runWorkflow = vi.fn();
const listTedis = vi.fn();
const listSkills = vi.fn();
const getSkill = vi.fn();

vi.mock("@/lib/api", () => ({
	osApi: {
		skills: {
			listByOrg: (...args: unknown[]) => listSkills(...args),
			get: (...args: unknown[]) => getSkill(...args),
			runWorkflow: (...args: unknown[]) => runWorkflow(...args),
		},
		tedis: { list: (...args: unknown[]) => listTedis(...args) },
	},
}));

vi.mock("@/router", () => ({
	osQueryClient: { invalidateQueries: vi.fn() },
}));

vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: {
		skillRuns: () => ["skill-runs-key"],
	},
}));

import { buildSkillsWebMcpTools } from "@/components/skills-webmcp-tools";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const BOUND_SKILL_ID = "33333333-3333-4333-8333-333333333333";

const TEDIS = {
	data: [
		{
			id: "11111111-1111-4111-8111-111111111111",
			slug: "cto",
			name: "CTO",
			status: "active",
		},
		{
			id: "22222222-2222-4222-8222-222222222222",
			slug: "cmo",
			name: "CMO",
			status: "active",
		},
	],
	pagination: { page: 1, limit: 50, total: 2 },
};

function runWorkflowOutput() {
	return {
		runId: "run-1",
		workflowInstanceId: "wf-1",
		status: "queued",
		workItemId: null,
		deduplicated: false,
	};
}

function tool(name: string, currentSkillId?: string) {
	const def = buildSkillsWebMcpTools(currentSkillId).find(
		(t) => t.name === name,
	);
	if (!def) throw new Error(`missing tool ${name}`);
	return def;
}

beforeEach(() => {
	runWorkflow.mockReset();
	listTedis.mockReset();
	listSkills.mockReset();
	getSkill.mockReset();
});

it("returns the skill's declaration in agent list and detail reads", async () => {
	listSkills.mockResolvedValue({
		entries: [{ id: BOUND_SKILL_ID, declaresReadOnly: true }],
		total: 1,
	});
	getSkill.mockResolvedValue({
		entry: {
			id: BOUND_SKILL_ID,
			content:
				"---\ncapabilities:\n  expectedAnnotations:\n    readOnly: true\n---",
		},
	});

	expect(
		(await tool("list_skills").execute({})).structuredContent,
	).toMatchObject({
		skills: [{ id: BOUND_SKILL_ID, declaresReadOnly: true }],
	});
	expect(
		(await tool("get_skill", BOUND_SKILL_ID).execute({})).structuredContent,
	).toMatchObject({ id: BOUND_SKILL_ID, declaresReadOnly: true });
});

describe("list_skills", () => {
	it.each([
		[1000, 50],
		[0, 1],
		[2.5, 2],
		[NaN, 25],
		[Infinity, 25],
		[undefined, 25],
	])("passes limit %s to listSkills as %s", async (limit, expected) => {
		listSkills.mockResolvedValue({ entries: [], total: 0 });

		const result = await tool("list_skills").execute({ limit });

		expect(result.isError).not.toBe(true);
		expect(listSkills).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ limit: expected }),
		);
	});
});

describe("run_skill_workflow", () => {
	it("resolves tediSlug to the tedi id, mints an idempotency key, and omits confirmDestructive by default", async () => {
		listTedis.mockResolvedValue(TEDIS);
		runWorkflow.mockResolvedValue(runWorkflowOutput());

		await tool("run_skill_workflow", BOUND_SKILL_ID).execute({
			tediSlug: "cmo",
			reason: "Agent-dispatched weekly digest",
			params: { week: 35 },
		});

		expect(runWorkflow).toHaveBeenCalledTimes(1);
		const input = runWorkflow.mock.calls[0]![0] as Record<string, unknown>;
		expect(input["skillId"]).toBe(BOUND_SKILL_ID);
		expect(input["tediId"]).toBe(TEDIS.data[1]!.id);
		expect(input["idempotencyKey"]).toMatch(UUID_RE);
		expect(input["confirmDestructive"]).toBeUndefined();
	});

	it("rejects an unknown tedi slug without dispatching a workflow", async () => {
		listTedis.mockResolvedValue(TEDIS);

		const result = await tool("run_skill_workflow", BOUND_SKILL_ID).execute({
			tediSlug: "nope",
			reason: "x",
		});

		expect(result.isError).toBe(true);
		expect(runWorkflow).not.toHaveBeenCalled();
	});
});

describe("default dependency loading", () => {
	it("retries the imports after a failed load instead of caching the failure", async () => {
		vi.resetModules();
		const listByOrg = vi.fn().mockResolvedValue({ entries: [], total: 0 });
		let attempts = 0;
		vi.doMock("@/lib/api", () => {
			attempts += 1;
			if (attempts === 1) throw new Error("chunk 404");
			return { osApi: { skills: { listByOrg } } };
		});
		const { buildSkillsWebMcpTools: build } =
			await import("@/components/skills-webmcp-tools");
		const listSkills = build().find((t) => t.name === "list_skills")!;

		expect((await listSkills.execute({})).isError).toBe(true);
		const second = await listSkills.execute({});
		expect(second.isError).toBeFalsy();
		expect(listByOrg).toHaveBeenCalledTimes(1);
		vi.doUnmock("@/lib/api");
	});
});
