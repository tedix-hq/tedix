import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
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

const tedisApi = vi.hoisted(() => ({
	getSetup: vi.fn(),
	list: vi.fn(),
	listOperationsSummaries: vi.fn(),
}));
const runtimeEntitlementsApi = vi.hoisted(() => ({
	get: vi.fn(),
}));
const permissionsApi = vi.hoisted(() => ({
	getProfile: vi.fn(),
	listPermissions: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		earnedDelegation: permissionsApi,
		runtimeEntitlements: runtimeEntitlementsApi,
		tedis: tedisApi,
	},
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	Link: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
}));

import {
	TeamEmpty,
	TediAvatar,
	TediRow,
	tediStatusBadge,
	TeamPage,
} from "./team-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const baseTedi: TediType = {
	id: "11111111-1111-4111-8111-111111111111",
	organizationId: "22222222-2222-4222-8222-222222222222",
	ownerUserId: null,
	scope: "organization",
	name: "cto",
	slug: "cto",
	displayName: "CTO Tedi",
	externalRef: null,
	tags: ["engineering"],
	personality: "Pragmatic engineering lead.\nSecond line never shows.",
	primaryModel: { ref: "example/atlas", label: "Atlas" },
	avatar: null,
	timezone: "Europe/Berlin",
	language: "en",
	installedSkills: ["record_skill"],
	installedPlugins: null,
	status: "active",
	billingState: "active",
	workerName: null,
	r2BucketName: null,
	runtimeState: "active",
	runtimeStatus: "running",
	lastActivityAt: "2026-08-13T08:00:00.000Z",
	lastSeenAt: "2026-08-13T07:00:00.000Z",
	lastSyncAt: null,
	createdAt: "2026-08-01T10:00:00.000Z",
	updatedAt: "2026-08-12T10:00:00.000Z",
};

describe("tediStatusBadge", () => {
	it("gives every status a plain label and badge, including a missing one", () => {
		expect(tediStatusBadge("active")).toEqual({
			label: "Active",
			variant: "success",
		});
		expect(tediStatusBadge("provisioning").label).toBe("Setting up");
		expect(tediStatusBadge("paused").variant).toBe("warning");
		expect(tediStatusBadge("error")).toEqual({
			label: "Needs attention",
			variant: "error",
		});
		expect(tediStatusBadge(null).label).toBe("Unknown");
	});
});

describe("TediAvatar", () => {
	it("renders an image for URL avatars", () => {
		const html = renderToStaticMarkup(
			<TediAvatar
				tedi={{ ...baseTedi, avatar: "https://cdn.tedix.dev/a.png" }}
			/>,
		);
		expect(html).toContain('src="https://cdn.tedix.dev/a.png"');
	});

	it("renders the emoji avatar as-is and a local role glyph otherwise", () => {
		expect(
			renderToStaticMarkup(<TediAvatar tedi={{ ...baseTedi, avatar: "🤖" }} />),
		).toContain("🤖");
		expect(renderToStaticMarkup(<TediAvatar tedi={baseTedi} />)).toContain(
			'data-entity-kind="tedi"',
		);
	});
});

describe("TediRow", () => {
	it("is one link to the tedi with its status, role, activity and model", () => {
		const html = renderToStaticMarkup(<TediRow tedi={baseTedi} />);
		expect(html).toContain(`href="/team/${baseTedi.id}"`);
		expect(html).toContain("CTO Tedi");
		expect(html).toContain("Active");
		expect(html).toContain("Pragmatic engineering lead.");
		expect(html).toContain("Atlas");
		expect(html).not.toContain("<button");
	});

	it("says when a tedi has no recorded activity", () => {
		const html = renderToStaticMarkup(
			<TediRow
				tedi={{
					...baseTedi,
					lastActivityAt: null,
					lastSeenAt: null,
					primaryModel: null,
				}}
			/>,
		);
		expect(html).toContain("No activity yet");
	});
});

describe("TeamEmpty", () => {
	it("explains the empty roster without implying failure", () => {
		expect(renderToStaticMarkup(<TeamEmpty />)).toContain("No tedis yet");
	});
});

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const cleanups: Array<() => void> = [];

function renderPage(): HTMLElement {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	function ControlledTeam() {
		const [page, setPage] = useState(1);
		return <TeamPage page={page} onPageChange={setPage} />;
	}
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<ControlledTeam />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

/** One macrotask tick is occasionally not enough for a query to settle. */
async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

describe("TeamPage", () => {
	beforeEach(() => {
		tedisApi.list.mockReset();
		tedisApi.getSetup.mockReset();
		tedisApi.listOperationsSummaries.mockReset();
		permissionsApi.getProfile.mockReset();
		permissionsApi.listPermissions.mockReset();
		runtimeEntitlementsApi.get.mockReset();
		runtimeEntitlementsApi.get.mockResolvedValue({
			entitlement: { planName: "Business", active: true },
			modelPolicy: null,
		});
		tedisApi.list.mockResolvedValue({
			data: [baseTedi],
			pagination: { total: 1, hasMore: false },
		});
	});

	afterEach(() => {
		while (cleanups.length > 0) cleanups.pop()?.();
	});

	it("renders every row from the one roster read, with no per-row requests", async () => {
		tedisApi.list.mockResolvedValue({
			data: Array.from({ length: 3 }, (_, index) => ({
				...baseTedi,
				id: `worker-${index}`,
				displayName: `Worker ${index}`,
			})),
			pagination: { total: 3, hasMore: false },
		});
		const container = renderPage();
		await flush();
		expect(
			container.querySelectorAll('[data-slot="collection"] li'),
		).toHaveLength(3);
		expect(container.textContent).not.toMatch(/loading/i);
		expect(tedisApi.list).toHaveBeenCalledTimes(1);
		expect(tedisApi.getSetup).not.toHaveBeenCalled();
		expect(tedisApi.listOperationsSummaries).not.toHaveBeenCalled();
		expect(permissionsApi.getProfile).not.toHaveBeenCalled();
		expect(permissionsApi.listPermissions).not.toHaveBeenCalled();
		expect(container.textContent).not.toContain("Showing");
		expect(container.textContent).not.toContain("Tedis cannot run");
	});

	it("shows one actionable notice when inference is blocked", async () => {
		runtimeEntitlementsApi.get.mockResolvedValue({
			entitlement: {
				planKey: "growth",
				planName: "Growth",
				status: "suspended",
				periodStart: "2026-08-01T00:00:00.000Z",
				periodEnd: "2100-01-01T00:00:00.000Z",
				active: false,
				settlementMode: "managed",
				source: "managed-plan",
				version: 1,
			},
			modelPolicy: null,
		});
		const container = renderPage();
		await flush();
		const text = container.textContent ?? "";
		expect(text).toContain("Tedis cannot run");
		expect(text).toContain("Growth is inactive, so tedis cannot use models.");
		expect(text).toContain("Review billing");
		expect(text).toContain("CTO Tedi");
		expect(container.querySelectorAll('[data-slot="alert"]')).toHaveLength(1);
	});

	it("shows the honest not-configured state without failing the roster", async () => {
		runtimeEntitlementsApi.get.mockResolvedValue({
			entitlement: null,
			modelPolicy: null,
		});
		const container = renderPage();
		await flush();
		const text = container.textContent ?? "";
		expect(text).toContain(
			"This organization has no plan, so tedis cannot use models.",
		);
		expect(text).toContain("Review billing");
		expect(text).toContain("CTO Tedi");
	});

	it("keeps the roster visible if runtime status cannot be read", async () => {
		runtimeEntitlementsApi.get.mockRejectedValue(new Error("read failed"));
		const container = renderPage();
		await flush();
		expect(container.textContent).toContain("Plan status could not be checked");
		expect(container.textContent).toContain("View usage");
		expect(container.textContent).toContain("CTO Tedi");
	});

	it("pages the complete roster and searches beyond the first page", async () => {
		const finance = {
			...baseTedi,
			id: "33333333-3333-4333-8333-333333333333",
			displayName: "Finance Tedi",
			slug: "finance",
			status: "active" as const,
		};
		const firstPage = Array.from({ length: 50 }, (_, index) => ({
			...baseTedi,
			id: `worker-${index}`,
			displayName: `Worker ${index}`,
			slug: `worker-${index}`,
		}));
		tedisApi.list.mockImplementation(
			async (input: { offset: number; search?: string }) => {
				if (input.search === "finance") {
					return {
						data: [finance],
						pagination: { total: 1, hasMore: false },
					};
				}
				return input.offset === 50
					? {
							data: [finance],
							pagination: { total: 51, hasMore: false },
						}
					: {
							data: firstPage,
							pagination: { total: 51, hasMore: true },
						};
			},
		);
		const container = renderPage();
		await flush();
		const input = container.querySelector<HTMLInputElement>(
			'input[aria-label="Search tedis"]',
		);
		expect(input?.closest('[data-slot="page-toolbar"]')).not.toBeNull();
		expect(
			container.querySelector('[aria-label="Filter by status"]'),
		).not.toBeNull();
		expect(container.textContent).not.toContain("51 results");
		expect(container.textContent).toContain("Showing 1–50 of 51 tedis");
		const next = container.querySelector<HTMLButtonElement>(
			'button[aria-label="Next page"]',
		);
		expect(next).not.toBeNull();
		expect(
			container.querySelector('[aria-live="polite"]')?.textContent,
		).toContain("Showing 1–50 of 51 tedis");
		await act(async () => next?.click());
		await flush();
		expect(tedisApi.list).toHaveBeenCalledWith(
			{ limit: 50, offset: 50, includePrimaryModel: true },
			expect.anything(),
		);
		expect(container.textContent).toContain("Showing 51–51 of 51 tedis");
		expect(container.textContent).toContain("Finance Tedi");
		const activeInput = container.querySelector<HTMLInputElement>(
			'input[aria-label="Search tedis"]',
		);
		await act(async () => {
			const setValue = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!;
			setValue.call(activeInput, "finance");
			activeInput!.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		await flush();
		expect(tedisApi.list).toHaveBeenCalledWith(
			{ limit: 50, offset: 0, search: "finance", includePrimaryModel: true },
			expect.anything(),
		);
		expect(container.textContent).not.toContain("Showing");
		expect(container.textContent).toContain("Finance Tedi");
		expect(
			container.querySelectorAll('[data-slot="collection"] li'),
		).toHaveLength(1);
	});
});
