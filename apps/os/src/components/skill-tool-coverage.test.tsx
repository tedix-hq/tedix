import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
	audit: vi.fn(),
	detail: vi.fn(),
	health: vi.fn(),
}));

vi.mock("@/lib/query-options/apps", () => ({
	appListQueryOptions: () => ({
		queryKey: ["apps"],
		queryFn: () =>
			Promise.resolve({
				data: [{ id: "app-1", slug: "mail", name: "Mail" }],
				pagination: { hasMore: false },
			}),
	}),
	appDetailQueryOptions: (appId: string) => ({
		queryKey: ["detail", appId],
		queryFn: () => harness.detail(appId),
	}),
	appLiveToolHealthQueryOptions: (slug: string) => ({
		queryKey: ["health", slug],
		queryFn: () => harness.health(slug),
	}),
}));
vi.mock("@/lib/query-options/skills", () => ({
	skillToolCoverageQueryOptions: (appId?: string) => ({
		queryKey: ["coverage", appId],
		queryFn: () => harness.audit(appId),
	}),
}));

import { SkillToolCoverage } from "./skill-tool-coverage";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

const emptyReport = {
	appId: "app-1",
	appSlug: "mail",
	summaryOnly: false,
	skillCount: 0,
	toolCount: 0,
	excludedToolCount: 0,
	coveredToolCount: 0,
	uncoveredToolCount: 0,
	skillsWithoutToolCoverage: [],
	toolsWithoutSkillCoverage: [],
	readOnlyToolsMissingOutputSchema: [],
	skillsWithUnresolvedToolMetadata: [],
	warnings: [
		"The selected app has no active tools. Check that you chose the right app before treating this as a complete check.",
	],
};

beforeEach(() => {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	harness.detail.mockResolvedValue({ app: null, catalogMcp: null });
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.resetAllMocks();
});

async function render() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<SkillToolCoverage />
			</QueryClientProvider>,
		),
	);
	await settle();
}

async function settle() {
	await act(async () => {
		for (let tick = 0; tick < 8; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

it("retries the first app's failed audit and shows the reported gaps", async () => {
	harness.audit.mockRejectedValueOnce(new Error("boom"));
	harness.audit.mockResolvedValue({
		...emptyReport,
		skillCount: 3,
		toolCount: 4,
		coveredToolCount: 2,
		uncoveredToolCount: 2,
		skillsWithoutToolCoverage: [
			{
				id: "skill-1",
				slug: "triage",
				title: "Triage inbox",
				hasWorkflow: true,
			},
		],
		toolsWithoutSkillCoverage: [
			{
				id: "tool-1",
				toolId: "mail_list",
				title: "List mail",
				readOnly: true,
				hasOutputSchema: true,
			},
		],
		readOnlyToolsMissingOutputSchema: [
			{ id: "tool-2", toolId: "mail_read", title: "Read mail" },
		],
		skillsWithUnresolvedToolMetadata: [
			{
				id: "skill-2",
				slug: null,
				title: "Weekly digest",
				toolNames: ["mail_digest"],
			},
		],
		warnings: [],
	});
	await render();
	expect(harness.audit).toHaveBeenNthCalledWith(1, "app-1");

	const retry = [...container.querySelectorAll("button")].find(
		(button) => button.textContent === "Try again",
	);
	act(() => retry?.click());
	await settle();
	expect(harness.audit).toHaveBeenNthCalledWith(2, "app-1");
	const text = container.textContent;
	expect(text).toContain("Your skills use 2 of the 4 things Mail can do");
	expect(text).toContain("Triage inbox");
	expect(text).toContain("Mail digest");
	// People see what an action does, not its ID.
	expect(text).not.toMatch(/mail_(digest|list|read)/);
	expect(text).toContain("List mail");
	expect(text).toContain("Read mail");
	expect(harness.health).not.toHaveBeenCalled();
});

it("counts a sign-in-free app's actions the way its app page lists them", async () => {
	harness.audit.mockResolvedValue(emptyReport);
	harness.detail.mockResolvedValue({
		app: { metadata: { mcpConfig: { aggregateApps: [{}] } } },
		catalogMcp: {
			mcpEndpointNormalized: "https://mail.example/mcp",
			authTypes: ["NONE"],
		},
	});
	harness.health.mockResolvedValue({
		allPassed: true,
		checks: [],
		inventory: {
			truncated: false,
			tools: [
				{ name: "mail__search_offers", readOnly: true },
				{ name: "mail__get_offer", title: "Get offer", readOnly: true },
			],
		},
	});
	await render();

	const text = container.textContent;
	expect(harness.health).toHaveBeenCalledWith("mail");
	expect(text).toContain("Your skills use 0 of the 2 things Mail can do");
	expect(text).toContain("You have no skills yet");
	expect(text).toContain("Search offers");
	expect(text).not.toContain("no active tools");
	expect(text).not.toContain("Look-ups that don't say what they return");
});
