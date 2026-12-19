import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { osApi } from "@/lib/api";
import { ProjectFactoryHealth, ProjectHealth } from "./work-project-health";

vi.mock("@/lib/api", () => ({
	osApi: {
		projects: {
			listHealthJudgments: vi.fn(),
			recordHealthJudgment: vi.fn(),
			inspectFactoryHealth: vi.fn(),
		},
	},
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: "owner" } },
	}),
}));
vi.mock("@/components/work-operations-shared", () => ({
	useWorkPrincipalNames: () => new Map([["user:user-1", "Ada Owner"]]),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const ORG_ID = "33333333-3333-4333-8333-333333333333";
const api = vi.mocked(osApi.projects);

function judgment(id: string, health: "on_track" | "at_risk", summary: string) {
	return {
		id,
		orgId: ORG_ID,
		projectId: PROJECT_ID,
		health,
		summary,
		judgedByType: "user" as const,
		judgedById: "user-1",
		observedAt: new Date().toISOString(),
		targetAt: null,
	};
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
	vi.clearAllMocks();
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	client.clear();
	host.remove();
});

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

it("records a judgment and shows it in the list", async () => {
	const existing = judgment("a", "on_track", "Shipping weekly.");
	const recorded = judgment("b", "at_risk", "Review is the bottleneck.");
	let stored = [existing];
	api.listHealthJudgments.mockImplementation(async () => stored as never);
	api.recordHealthJudgment.mockImplementation(async () => {
		stored = [recorded, existing];
		return recorded as never;
	});

	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<ProjectHealth projectId={PROJECT_ID} organizationId={ORG_ID} />
			</QueryClientProvider>,
		),
	);
	await flush();
	expect(host.textContent).toContain("Shipping weekly.");
	expect(host.textContent).toContain("Ada Owner");

	const atRisk = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "At risk",
	)!;
	await act(async () => atRisk.click());
	const textarea = host.querySelector("textarea")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(textarea, "Review is the bottleneck.");
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const submit = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Record judgment",
	)!;
	await act(async () => submit.click());
	await flush();

	expect(api.recordHealthJudgment).toHaveBeenCalledWith({
		id: PROJECT_ID,
		health: "at_risk",
		summary: "Review is the bottleneck.",
	});
	const rows = [...host.querySelectorAll("[data-health-judgment]")];
	expect(rows.map((row) => row.getAttribute("data-health-judgment"))).toEqual([
		"at_risk",
		"on_track",
	]);
	expect(rows[0]!.textContent).toContain("Review is the bottleneck.");
});

it("shows a failed factory-health read with Retry instead of hiding it", async () => {
	api.inspectFactoryHealth
		.mockRejectedValueOnce(new Error("network down"))
		.mockResolvedValue({
			data: [
				{
					skillId: "skill-1",
					projectId: PROJECT_ID,
					name: "Weekly report",
					verdict: "healthy",
					reason: "Delivered on schedule.",
				},
			],
		} as never);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<ProjectFactoryHealth projectId={PROJECT_ID} />
			</QueryClientProvider>,
		),
	);
	await flush();
	expect(host.textContent).toContain("Factory health unavailable");

	const retry = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Retry",
	)!;
	await act(async () => retry.click());
	await flush();
	expect(host.textContent).toContain("Weekly report");
	expect(host.textContent).not.toContain("Factory health unavailable");
});

it("shows the 21st judgment after retrying the next page", async () => {
	const observedAt = "2026-12-01T00:00:00.000Z";
	const judgments = Array.from({ length: 21 }, (_, index) => ({
		...judgment(
			`44444444-4444-4444-8444-${String(21 - index).padStart(12, "0")}`,
			"on_track",
			`Judgment ${index + 1}.`,
		),
		observedAt,
	}));
	api.listHealthJudgments
		.mockResolvedValueOnce(judgments)
		.mockRejectedValueOnce(new Error("Page unavailable"))
		.mockResolvedValueOnce(judgments.slice(20));

	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<ProjectHealth projectId={PROJECT_ID} organizationId={ORG_ID} />
			</QueryClientProvider>,
		),
	);
	await flush();

	const showOlder = () =>
		[...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Show older judgments",
		);
	expect(host.querySelectorAll("[data-health-judgment]")).toHaveLength(20);
	expect(host.textContent).not.toContain("Judgment 21.");
	await act(async () => showOlder()!.click());
	await flush();

	expect(api.listHealthJudgments.mock.lastCall?.[0]).toEqual({
		id: PROJECT_ID,
		limit: 21,
		before: { observedAt, id: judgments[19]!.id },
	});
	expect(host.textContent).toContain("Older judgments could not be loaded.");
	expect(host.querySelectorAll("[data-health-judgment]")).toHaveLength(20);

	await act(async () => showOlder()!.click());
	await flush();
	const rows = [...host.querySelectorAll("[data-health-judgment]")];
	expect(rows).toHaveLength(21);
	expect(rows[20]!.textContent).toContain("Judgment 21.");
	expect(showOlder()).toBeUndefined();
});
