import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const harness = vi.hoisted(() => ({
	audit: vi.fn(),
}));

vi.mock("@/lib/query-options/apps", () => ({
	appListQueryOptions: () => ({
		queryKey: ["apps"],
		queryFn: () =>
			Promise.resolve({
				data: [{ id: "app-1", name: "Mail" }],
				pagination: { hasMore: false },
			}),
	}),
}));
vi.mock("@/lib/query-options/skills", () => ({
	skillToolCoverageQueryOptions: (appId?: string) => ({
		queryKey: ["coverage", appId],
		queryFn: () => harness.audit(appId),
	}),
}));
vi.mock("@tanstack/react-router", () => ({
	Link: (props: { children?: unknown }) => <a>{String(props.children)}</a>,
}));

import { SkillToolCoverage } from "./skill-tool-coverage";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	harness.audit.mockResolvedValue({
		appId: "app-1",
		appSlug: "mail",
		summaryOnly: false,
		skillCount: 3,
		toolCount: 4,
		excludedToolCount: 0,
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
				hasOutputSchema: false,
			},
		],
		readOnlyToolsMissingOutputSchema: [
			{ id: "tool-1", toolId: "mail_list", title: "List mail" },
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
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

describe("SkillToolCoverage", () => {
	it("audits the first app and lists each kind of gap", async () => {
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
		await act(async () => {
			for (let tick = 0; tick < 6; tick += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});

		expect(harness.audit).toHaveBeenCalledWith("app-1");
		const text = container.textContent ?? "";
		expect(text).toContain("2 of 4 Mail tools are used by a skill");
		expect(text).toContain("Triage inbox");
		expect(text).toContain("Weekly digest");
		expect(text).toContain("mail_digest");
		expect(text).toContain("Read-only tools without an output schema (1)");
		expect(text).toContain("No output schema");
	});

	it("says it could not load and retries when the report fails", async () => {
		harness.audit.mockRejectedValueOnce(new Error("boom"));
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
		await act(async () => {
			for (let tick = 0; tick < 6; tick += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(container.textContent).toContain(
			"Tool coverage could not be loaded",
		);

		const retry = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Retry",
		);
		act(() => retry?.click());
		await act(async () => {
			for (let tick = 0; tick < 6; tick += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(container.textContent).toContain("Triage inbox");
	});
});
