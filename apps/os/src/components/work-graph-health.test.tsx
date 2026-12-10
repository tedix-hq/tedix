import type {
	OrgGraphHealthReportOutput,
	WorkGraphHealthReportOutput,
} from "@tedix/api-contract/schemas/work-items";
import { renderToStaticMarkup } from "react-dom/server";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { WorkGraphHealth, workGraphIssues } from "./work-graph-health";

const answers = vi.hoisted(() => ({}) as Record<string, unknown>);
const invalidateQueries = vi.hoisted(() => vi.fn());
const runSteward = vi.hoisted(() =>
	vi.fn(async (_input: unknown) => ({
		actions: {
			linkedDuplicateRelations: 2,
			flaggedNaming: 1,
			flaggedExpiredAttempts: 0,
		},
	})),
);

vi.mock("@tanstack/react-query", () => ({
	useQuery: (options: { key: string }) => ({
		isPending: false,
		isError: false,
		data: answers[options.key],
	}),
	useQueryClient: () => ({ invalidateQueries }),
	useMutation: (options: {
		mutationFn: () => Promise<unknown>;
		onSuccess?: () => unknown;
	}) => ({
		isPending: false,
		isError: false,
		data: undefined,
		mutate: () => void options.mutationFn().then(() => options.onSuccess?.()),
	}),
}));
vi.mock("@/lib/api", () => ({
	osApi: { workItems: { runWorkGraphSteward: runSteward } },
}));
vi.mock("@/lib/os-query-options", () => ({
	workGraphHealthQueryOptions: () => ({ key: "health" }),
	orgGraphHealthQueryOptions: () => ({ key: "blockers" }),
	osQueryKeys: {
		workGraphHealth: () => ["work-graph-health"],
		orgGraphHealth: () => ["org-graph-health"],
	},
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: answers.context }),
}));
vi.mock("@/lib/work-refresh", () => ({ workRefreshOptions: {} }));

const healthy: WorkGraphHealthReportOutput = {
	orgId: "org",
	projectId: null,
	generatedAt: "2026-12-10T00:00:00.000Z",
	idleThresholdDays: 14,
	dupThreshold: 0.85,
	scannedCount: 10,
	duplicates: [],
	idleAccepted: [],
	naming: [],
	expiredAttempts: [],
	counts: {
		duplicateClusters: 0,
		duplicateItems: 0,
		idleAccepted: 0,
		naming: 0,
		expiredAttempts: 0,
	},
	truncated: { scan: false, idleAccepted: false, expiredAttempts: false },
};
const unhealthy: WorkGraphHealthReportOutput = {
	...healthy,
	idleAccepted: [
		{
			workItemId: "stale-1",
			title: "Old migration",
			disposition: "accepted",
			readiness: "ready",
			lastActivityAt: "2026-11-01T00:00:00.000Z",
			idleDays: 39,
			suggestedAction: "review_idle",
		} as WorkGraphHealthReportOutput["idleAccepted"][number],
	],
	naming: [
		{
			workItemId: "orphan-1",
			issue: "orphan_parent",
			detail: "Parent is missing",
			suggestedAction: "flag",
		},
	],
	counts: { ...healthy.counts, idleAccepted: 1, naming: 1 },
};
const noBlockers = {
	rootBlockers: [],
} as unknown as OrgGraphHealthReportOutput;
const admin = { authority: { role: "admin", permissions: [] } };
const member = { authority: { role: "member", permissions: [] } };

beforeEach(() => {
	for (const key of Object.keys(answers)) delete answers[key];
	invalidateQueries.mockClear();
	runSteward.mockClear();
});

it("renders nothing while the graph is healthy and nothing blocks", () => {
	Object.assign(answers, {
		health: healthy,
		blockers: noBlockers,
		context: admin,
	});
	expect(renderToStaticMarkup(<WorkGraphHealth />)).toBe("");
	expect(workGraphIssues(healthy)).toEqual([]);
});

it("lists each issue type with links to the tasks and the blocker counts", () => {
	Object.assign(answers, {
		health: unhealthy,
		blockers: {
			rootBlockers: [
				{ id: "root-1", title: "Fix the API", downstreamBlockedCount: 7 },
				{ id: "root-2", title: "Rotate keys", downstreamBlockedCount: 2 },
			],
		},
		context: member,
	});
	const page = new DOMParser().parseFromString(
		renderToStaticMarkup(<WorkGraphHealth />),
		"text/html",
	);
	const text = page.body.textContent ?? "";
	expect(text).toContain("2 problems in your work");
	expect(text).toContain("Stale tasks: accepted but quiet: 1");
	expect(text).toContain("Orphaned tasks: their parent is gone: 1");
	expect(page.querySelector('a[href="/work/items/stale-1"]')).not.toBeNull();
	expect(page.querySelector('a[href="/work/items/orphan-1"]')).not.toBeNull();
	const ranking = page.querySelector('[aria-label="Top blockers"]');
	expect(ranking?.textContent).toContain("Fix the API");
	expect(ranking?.textContent).toContain("7 blocked");
	expect(ranking?.textContent).toContain("2 blocked");
	expect(text).not.toContain("Run steward");
});

it("lets an admin run the steward and refreshes both reports", async () => {
	Object.assign(answers, {
		health: unhealthy,
		blockers: noBlockers,
		context: admin,
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<WorkGraphHealth />));
	const button = [...host.querySelectorAll("button")].find(
		(el) => el.textContent === "Run steward",
	);
	expect(button).toBeDefined();
	await act(async () => button?.click());
	expect(runSteward).toHaveBeenCalledWith(
		expect.objectContaining({ apply: true }),
	);
	expect(invalidateQueries.mock.calls.map(([arg]) => arg.queryKey)).toEqual([
		["work-graph-health"],
		["org-graph-health"],
	]);
	await act(async () => root.unmount());
	host.remove();
});
