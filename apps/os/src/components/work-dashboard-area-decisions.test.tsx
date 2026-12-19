import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
	inbox: {} as Record<string, unknown>,
	getProject: vi.fn(),
	listProjects: vi.fn(),
	rows: [] as { project: string }[],
}));

vi.mock("@/lib/api", () => ({
	osApi: { projects: { get: state.getProject, list: state.listProjects } },
}));
vi.mock("@/lib/shared-deck-inbox", () => ({ useDeckInbox: () => state.inbox }));
vi.mock("@/lib/use-card-schedule", () => ({
	useCardSchedule: () => ({ now: new Date(0), timeZone: "UTC" }),
}));
vi.mock("./decision-deck-projection", () => ({
	projectDecisionDeck: () => ({ rows: state.rows }),
}));

import { AreaDecisions } from "./work-dashboard-area-decisions";

function areaDecisions(client: QueryClient) {
	return (
		<QueryClientProvider client={client}>
			<AreaDecisions refreshMs={0} selected={undefined} onSelect={() => {}} />
		</QueryClientProvider>
	);
}

const render = () => renderToStaticMarkup(areaDecisions(new QueryClient()));

beforeEach(() => {
	state.rows = [];
	state.getProject.mockReset();
	state.listProjects.mockReset();
	state.inbox = {
		pending: false,
		failed: false,
		refetch: vi.fn(),
		requests: [],
		work: [],
		factoryCards: [],
		factoryWaiting: [],
		approvals: { data: [] },
	};
});

it("never says there are no decisions while loading or after a failure", () => {
	state.inbox = { ...state.inbox, pending: true };
	expect(render()).not.toContain("No open decisions");
	expect(render()).toContain("Reading open decisions");

	state.inbox = { ...state.inbox, pending: false, failed: true };
	const failed = render();
	expect(failed).not.toContain("No open decisions");
	expect(failed).toContain("Retry");
});

it("keeps decisions without a project in an unnamed area", () => {
	state.rows = [{ project: "Unfiled" }, { project: "Organization" }];
	expect(render()).toContain("Unnamed area");
});

it("retries a failed lookup and names project 101 without relying on the first page", async () => {
	const id = "00000000-0000-4000-8000-000000000101";
	state.rows = [{ project: id }, { project: id }];
	state.listProjects.mockResolvedValue({
		data: Array.from({ length: 100 }, (_, index) => ({
			id: `project-${index + 1}`,
			name: `Project ${index + 1}`,
		})),
		pagination: { limit: 100, offset: 0, total: 101, hasMore: true },
	});
	state.getProject
		.mockRejectedValueOnce(new Error("Failed to fetch"))
		.mockResolvedValueOnce({ id, name: "Project 101" });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => root.render(areaDecisions(client)));
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain("Area names could not be loaded");
		});
		expect(host.textContent).not.toContain("Unnamed area");
		const retry = host.querySelector("button");
		expect(retry?.textContent).toBe("Retry");
		await act(async () => retry?.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			const rows = host.querySelectorAll("[data-area-decisions] li");
			expect(rows).toHaveLength(1);
			expect(rows[0]?.textContent).toContain("Project 101");
		});
		expect(state.getProject).toHaveBeenCalledTimes(2);
		expect(state.getProject.mock.calls.map(([input]) => input)).toEqual([
			{ id },
			{ id },
		]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
