import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const TEDI_ID = "11111111-1111-4111-8111-111111111111";

// The route component reads its param and renders TanStack links; neither works
// without a RouterProvider, so the router surface this file touches is stubbed.
vi.mock("@tanstack/react-router", () => ({
	useParams: () => ({ tediId: TEDI_ID }),
	useRouterState: () => `/team/${TEDI_ID}`,
	Outlet: () => <div>Nested tedi route</div>,
	Link: ({ children, ...props }: { children?: ReactNode }) => (
		<a href="/team" {...props}>
			{children}
		</a>
	),
}));

const tedisApi = vi.hoisted(() => ({
	get: vi.fn(),
	list: vi.fn(),
}));
const delegationApi = vi.hoisted(() => ({ getProfile: vi.fn() }));
const runtimeApi = vi.hoisted(() => ({ listEvents: vi.fn() }));
const growthApi = vi.hoisted(() => ({ latest: vi.fn() }));
const memoryGraphApi = vi.hoisted(() => ({
	expertise: vi.fn(),
	graph: { visualization: vi.fn() },
}));
const rationaleApi = vi.hoisted(() => ({
	list: vi.fn(),
	getExplanation: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: tedisApi,
		earnedDelegation: delegationApi,
		cognitiveRuntime: runtimeApi,
		growthSnapshots: growthApi,
		memoryGraph: memoryGraphApi,
		rationaleRecords: rationaleApi,
	},
}));

import {
	TediDetailHeader,
	TediDetailPage,
	TediWiringView,
} from "./tedi-detail";
import * as localInference from "@/lib/local-inference";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const T = "2026-08-12T08:30:00.000Z";

const tedi = (overrides: Partial<TediType> = {}): TediType =>
	({
		id: TEDI_ID,
		organizationId: "org-1",
		name: "miles",
		slug: "miles",
		displayName: "Miles",
		avatar: null,
		personality: "Numbers-first revenue analyst",
		primaryModel: { ref: "example/atlas", label: "Atlas" },
		status: "active",
		scope: "org",
		runtimeStatus: "running",
		lastActivityAt: T,
		lastSeenAt: T,
		...overrides,
	}) as unknown as TediType;

// ---------------------------------------------------------------------------
// Presentational subcomponents
// ---------------------------------------------------------------------------

describe("TediDetailHeader", () => {
	it("labels a local tedi without claiming it runs or was recently active", () => {
		const local = vi
			.spyOn(localInference, "isLocalSession")
			.mockReturnValue(true);
		try {
			const html = renderToStaticMarkup(<TediDetailHeader tedi={tedi()} />);
			expect(html).toContain("Configured");
			expect(html).toContain("Does not run in local mode");
			expect(html).not.toContain("Active");
		} finally {
			local.mockRestore();
		}
	});
	it("names the tedi, its role, status, model and last activity", () => {
		const local = vi
			.spyOn(localInference, "isLocalSession")
			.mockReturnValue(false);
		try {
			const html = renderToStaticMarkup(<TediDetailHeader tedi={tedi()} />);
			expect(html).toContain("Miles");
			expect(html).toContain("Numbers-first revenue analyst");
			expect(html).toContain("Active");
			expect(html).toContain("Atlas");
			expect(html).not.toContain("Does not run in local mode");
		} finally {
			local.mockRestore();
		}
	});
});

// ---------------------------------------------------------------------------
// Route component
// ---------------------------------------------------------------------------

const cleanups: Array<() => void> = [];

function renderPage(): HTMLElement {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<TediDetailPage />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

beforeEach(() => {
	for (const mock of [
		...Object.values(tedisApi),
		...Object.values(delegationApi),
		...Object.values(runtimeApi),
		...Object.values(growthApi),
		memoryGraphApi.expertise,
		memoryGraphApi.graph.visualization,
		...Object.values(rationaleApi),
	]) {
		mock.mockReset();
	}
	tedisApi.list.mockResolvedValue({
		data: [tedi()],
		pagination: {
			limit: 100,
			offset: 0,
			total: 1,
			hasMore: false,
		},
	});
	tedisApi.get.mockResolvedValue(tedi());
	delegationApi.getProfile.mockRejectedValue(new Error("not under test"));
	runtimeApi.listEvents.mockResolvedValue({ events: [], nextBefore: null });
	growthApi.latest.mockResolvedValue(null);
	memoryGraphApi.expertise.mockResolvedValue({ expertise: [] });
	memoryGraphApi.graph.visualization.mockResolvedValue({
		nodes: [],
		edges: [],
		meta: undefined,
	});
	rationaleApi.list.mockResolvedValue({
		data: [],
		pagination: { limit: 25, offset: 0, total: 0, hasMore: false },
	});
});

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

describe("TediDetailPage", () => {
	it("reads the exact tedi id and nothing else for the header", async () => {
		renderPage();
		await flush();
		expect(tedisApi.get).toHaveBeenCalledWith(
			{ tediId: TEDI_ID },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(delegationApi.getProfile).not.toHaveBeenCalled();
	});

	it("renders lazy sibling navigation and its nested outlet", async () => {
		const container = renderPage();
		await flush();
		expect(
			container.querySelector(
				'[role="group"][aria-label="Tedi sections"] [role="tablist"]',
			),
		).not.toBeNull();
		expect(
			container.querySelector('[role="tab"][aria-selected="true"]')
				?.textContent,
		).toBe("Overview");
		expect(
			[...container.querySelectorAll('[role="tab"]')].map(
				(tab) => tab.textContent,
			),
		).toEqual([
			"Overview",
			"Permissions",
			"Tool use",
			"Learning",
			"Memory",
			"Email",
			"Settings",
		]);
		expect(container.textContent).toContain("Nested tedi route");
	});

	it("reports a failed exact detail read without hiding navigation", async () => {
		tedisApi.get.mockRejectedValue(new Error("D1 unavailable"));
		const container = renderPage();
		await flush();
		expect(container.textContent).toContain("This tedi could not be loaded");
		expect(container.textContent).toContain("Nested tedi route");
	});
});

describe("TediWiringView", () => {
	it("shows the configuration sections and a copy button, without ids", () => {
		const html = renderToStaticMarkup(
			<TediWiringView tedi={tedi({ installedSkills: ["close-the-month"] })} />,
		);
		expect(html).toContain("Configuration");
		expect(html).toContain("Copy as Markdown");
		expect(html).toContain("close-the-month");
		expect(html).not.toContain(TEDI_ID);
	});
});
