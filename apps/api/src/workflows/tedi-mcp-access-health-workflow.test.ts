import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	listOrganizations: vi.fn(),
	runBatch: vi.fn(),
}));

vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
	withCoreStore: (_env: unknown, run: () => unknown) => run(),
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: vi.fn(),
	listOrganizations: mocks.listOrganizations,
}));
vi.mock("@tedix/db/queries/app-records", () => ({ getAppById: vi.fn() }));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppBySlugForOrg: vi.fn(),
	getAppsByOrganization: async () => [],
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({ getTediById: vi.fn() }));
vi.mock("@tedix/db/queries/tedi-roster", () => ({
	getTedisByOrganization: async () => [],
}));
vi.mock("../services/tedi-mcp-access", () => ({
	runTediMcpAccessBatchOnTargets: mocks.runBatch,
	toTediMcpAccessHealth: (result: unknown) => result,
}));

import { TediMcpAccessHealthWorkflow } from "./tedi-mcp-access-health-workflow";

const stepNames: string[] = [];
const workflowStep = {
	do: async (name: string, ...args: unknown[]) => {
		stepNames.push(name);
		return (args.at(-1) as () => Promise<unknown>)();
	},
} as never;

beforeEach(() => {
	vi.resetAllMocks();
	stepNames.length = 0;
	mocks.runBatch.mockResolvedValue({
		healthy: true,
		checkedAt: "2026-12-16T00:00:00.000Z",
		totalAssignments: 0,
		valid: 0,
		invalid: 0,
		skipped: 0,
		repaired: 0,
		failed: 0,
	});
});

it("checks every organization when none are named, past the first 50", async () => {
	const all = Array.from({ length: 51 }, (_, i) => ({
		id: `org-${i}`,
		slug: `slug-${i}`,
	}));
	mocks.listOrganizations.mockImplementation(
		async (_db, { limit, offset }: { limit: number; offset: number }) =>
			all.slice(offset, offset + limit),
	);

	const workflow = new TediMcpAccessHealthWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	const result = await workflow.run(
		{
			instanceId: "workflow",
			payload: { source: "cron", repairInvalid: true },
		} as never,
		workflowStep,
	);

	expect(result.organizations).toBe(51);
	expect(stepNames.filter((name) => name.startsWith("check "))).toHaveLength(
		51,
	);
	expect(stepNames).toContain("check slug-50");
});
