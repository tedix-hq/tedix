import type {
	OsOutput,
	OsOutputLibraryItem,
} from "@tedix/api-contract/schemas/os-workspaces";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const outputsApi = vi.hoisted(() => ({
	library: vi.fn(),
	rename: vi.fn(),
	archive: vi.fn(),
	restore: vi.fn(),
	delete: vi.fn(),
}));
const libraryApps = vi.hoisted(() => ({
	items: [],
	pending: false,
	failed: false,
	truncated: false,
	retry: vi.fn(),
}));
vi.mock("@/lib/use-library-apps", () => ({
	useLibraryApps: () => libraryApps,
}));
const navigate = vi.hoisted(() => vi.fn());

const access = vi.hoisted(() => ({
	permissions: [] as string[],
	roles: {} as Record<string, string>,
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { outputs: outputsApi },
		userSettings: {
			getContext: async () => ({
				authority: { role: "member", permissions: access.permissions },
			}),
		},
		osCollaborators: {
			access: async ({ workspaceId }: { workspaceId: string }) => ({
				role: access.roles[workspaceId] ?? "use",
				leave: { allowed: true },
			}),
		},
	},
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigate,
}));
vi.mock("@/components/share-controls", () => ({
	ShareDialog: () => <div role="dialog">Share this file</div>,
}));

import { OutputsPage } from "./outputs-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const OUTPUT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORKSPACE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REVISION_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const output: OsOutput = {
	id: OUTPUT_ID,
	organizationId: "org-1",
	workspaceId: WORKSPACE_ID,
	kind: "document",
	title: "Weekly report",
	status: "active",
	currentRevisionId: REVISION_ID,
	createdByKind: "user",
	createdById: "user-1",
	createdAt: "2026-08-01T10:00:00.000Z",
	updatedAt: "2026-08-12T10:00:00.000Z",
	pinnedAt: null,
	folderPath: null,
};

function libraryItem(
	overrides: Partial<OsOutputLibraryItem> = {},
): OsOutputLibraryItem {
	return {
		output,
		workspace: {
			id: WORKSPACE_ID,
			name: "Q3 planning",
			status: "active",
		},
		currentRevision: {
			id: REVISION_ID,
			revision: 2,
			createdAt: output.updatedAt,
		},
		scope: "mine",
		preview: {
			kind: "document",
			lines: ["Weekly plan", "Ship the governed workspace."],
			blockCount: 2,
		},
		...overrides,
	};
}

const cleanups: Array<() => void> = [];
const storage = new Map<string, string>();

function renderPage(): HTMLElement {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<OutputsPage />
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

function clickButton(container: Element, label: string) {
	const button = [...container.querySelectorAll("button")].find((candidate) =>
		(candidate.textContent ?? "").includes(label),
	);
	if (!button) throw new Error(`button not found: ${label}`);
	act(() => button.click());
}

beforeEach(() => {
	for (const method of Object.values(outputsApi)) method.mockReset();
	navigate.mockReset();
	access.permissions = [];
	access.roles = {};
	Object.defineProperty(window, "localStorage", {
		configurable: true,
		value: {
			clear: () => storage.clear(),
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
			key: (index: number) => [...storage.keys()][index] ?? null,
			get length() {
				return storage.size;
			},
		},
	});
	window.localStorage.clear();
});

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

describe("OutputsPage", () => {
	it("keeps metadata-only cards openable", async () => {
		outputsApi.library.mockResolvedValue({
			items: [libraryItem({ preview: { kind: "metadata" } })],
			truncated: false,
		});
		const container = renderPage();
		await flush();
		expect(container.textContent).toContain("Open to view content");
		const open = container.querySelector<HTMLButtonElement>(
			'button[aria-label="Open Weekly report in Q3 planning"]',
		);
		expect(open?.disabled).toBe(false);
		act(() => open!.click());
		expect(navigate).toHaveBeenCalled();
	});

	it.each(["grid", "list"])(
		"keeps one action row, Open then an icon-only ⋯, in %s layout",
		async (layout) => {
			window.localStorage.setItem("tedix:outputs:layout:v1", layout);
			outputsApi.library.mockResolvedValue({
				items: [libraryItem()],
				truncated: false,
			});
			const container = renderPage();
			await flush();
			const card = container.querySelector("li[aria-label^='Open ']")!;
			expect(card.getAttribute("role")).toBeNull();
			expect(card.hasAttribute("tabindex")).toBe(false);
			const open = card.querySelector<HTMLButtonElement>(
				'button[aria-label="Open Weekly report in Q3 planning"]',
			);
			expect(open).not.toBeNull();
			expect(open?.textContent).toBe("Open");
			expect(open?.getAttribute("tabindex")).toBe("0");
			expect(open?.className).toContain("inset-px");
			expect(open?.className).not.toContain("inset-0");
			expect(
				card.querySelector("button button, [role=button] button"),
			).toBeNull();
			// Share sits in the menu: a button beside Open lies under Open's
			// card-wide click layer, so a pointer click on it opened the output.
			expect(
				[...card.querySelectorAll("button")].map((button) =>
					button.getAttribute("aria-label"),
				),
			).toEqual([
				"Open Weekly report in Q3 planning",
				"More actions for Weekly report",
			]);
			const more = card.querySelector<HTMLButtonElement>(
				'button[aria-label="More actions for Weekly report"]',
			)!;
			expect(more.textContent).toBe("");
			expect(more.className).toContain("z-10");
			act(() => more.click());
			expect(navigate).not.toHaveBeenCalled();
			act(() => open!.click());
			expect(navigate).toHaveBeenCalledTimes(1);
		},
	);

	it("lists archived outputs under Archived, loading them only when asked", async () => {
		const archivedItem = libraryItem({
			output: { ...output, title: "Old plan", status: "archived" },
		});
		outputsApi.library.mockImplementation(
			async ({ status }: { status?: string }) =>
				status === "archived"
					? { items: [archivedItem], truncated: false }
					: { items: [libraryItem()], truncated: false },
		);
		const container = renderPage();
		await flush();
		expect(outputsApi.library).toHaveBeenCalledTimes(1);
		expect(outputsApi.library.mock.calls[0]?.[0]).toMatchObject({
			status: "active",
		});
		const archivedTab = [
			...container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
		].find((tab) => tab.textContent?.startsWith("Archived"))!;
		act(() => archivedTab.click());
		await flush();
		expect(outputsApi.library.mock.calls.at(-1)?.[0]).toMatchObject({
			status: "archived",
		});
		expect(container.textContent).toContain("Old plan");
		expect(container.textContent).not.toContain("Weekly report");
		expect(archivedTab.textContent).toContain("Archived 1");
	});

	it("permanently deletes an archived file for an admin after confirming its dependents", async () => {
		access.permissions = ["os:admin"];
		const archivedItem = libraryItem({
			output: { ...output, title: "Old plan", status: "archived" },
		});
		let archived = [archivedItem];
		outputsApi.library.mockImplementation(
			async ({ status }: { status?: string }) =>
				status === "archived"
					? { items: archived, truncated: false }
					: { items: [libraryItem()], truncated: false },
		);
		const container = renderPage();
		await flush();
		const menuLabels = async (title: string) => {
			await act(async () => {
				container
					.querySelector<HTMLButtonElement>(
						`button[aria-label="More actions for ${title}"]`,
					)!
					.click();
			});
			await flush();
			const items = [...document.querySelectorAll('[role="menuitem"]')];
			return items.map((item) => item.textContent?.trim());
		};
		expect(await menuLabels("Weekly report")).not.toContain(
			"Delete permanently",
		);
		await act(async () => {
			document.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			);
		});
		await flush();

		act(() =>
			[...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
				.find((tab) => tab.textContent?.startsWith("Archived"))!
				.click(),
		);
		await flush();
		expect(await menuLabels("Old plan")).toContain("Delete permanently");
		act(() =>
			[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
				.find((item) => item.textContent?.includes("Delete permanently"))!
				.click(),
		);
		await flush();
		const dialog = () => document.querySelector('[role="dialog"]')!;
		expect(dialog().textContent).toContain("Delete “Old plan” permanently?");
		expect(outputsApi.delete).not.toHaveBeenCalled();

		outputsApi.delete.mockRejectedValueOnce(
			Object.assign(new Error("This output is still in use"), {
				code: "CONFLICT",
				data: {
					code: "ROW_IN_USE",
					dependents: [
						{ key: "work_item:w-1", label: "Linked from Work “Ship Q3”" },
					],
				},
			}),
		);
		clickButton(dialog(), "Delete permanently");
		await flush();
		expect(outputsApi.delete.mock.calls[0]?.[0]).toEqual({
			outputId: OUTPUT_ID,
		});
		expect(dialog().textContent).toContain("Linked from Work “Ship Q3”");

		outputsApi.delete.mockImplementationOnce(async () => {
			archived = [];
			return { deleted: true };
		});
		clickButton(dialog(), "Delete anyway");
		await flush();
		expect(outputsApi.delete.mock.calls[1]?.[0]).toEqual({
			outputId: OUTPUT_ID,
			acknowledgeDependents: ["work_item:w-1"],
		});
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(container.textContent).not.toContain("Old plan");
	});

	it("never offers permanent delete without os:admin", async () => {
		access.permissions = ["os:author"];
		outputsApi.library.mockResolvedValue({
			items: [
				libraryItem({
					output: { ...output, title: "Old plan", status: "archived" },
				}),
			],
			truncated: false,
		});
		const container = renderPage();
		await flush();
		await act(async () => {
			container
				.querySelector<HTMLButtonElement>(
					'button[aria-label="More actions for Old plan"]',
				)!
				.click();
		});
		await flush();
		const labels = [...document.querySelectorAll('[role="menuitem"]')].map(
			(item) => item.textContent?.trim(),
		);
		expect(labels).toContain("Restore");
		expect(labels).not.toContain("Delete permanently");
	});

	it("opens an active workspace-backed output in the collaborative workbench", async () => {
		outputsApi.library.mockResolvedValue({
			items: [libraryItem()],
			truncated: false,
		});
		const container = renderPage();
		await flush();

		const card = container.querySelector(
			'button[aria-label="Open Weekly report in Q3 planning"]',
		);
		expect(card).not.toBeNull();
		act(() => (card as HTMLElement).click());

		expect(navigate).toHaveBeenCalledWith({
			to: "/workspace/$workspaceId",
			params: { workspaceId: WORKSPACE_ID },
			search: {
				workpiece: `output:${OUTPUT_ID}`,
				pane: "workpiece",
			},
		});
	});

	describe("Slides in an active workspace", () => {
		const SECOND_WORKSPACE_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
		const deck = (id: string, title: string, workspaceId: string) =>
			libraryItem({
				output: {
					...output,
					id,
					kind: "presentation",
					title,
					workspaceId,
				},
				workspace: { id: workspaceId, name: "Q3 planning", status: "active" },
				preview: {
					kind: "presentation",
					title,
					bullets: [],
					slideCount: 2,
				},
			});
		const BUILD_DECK = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
		const USE_DECK = "aaaaaaaa-aaaa-4aaa-8aaa-000000000002";

		async function menuOf(container: Element, title: string) {
			const more = container.querySelector<HTMLButtonElement>(
				`button[aria-label="More actions for ${title}"]`,
			)!;
			await act(async () => {
				more.click();
			});
			await flush();
			return [...document.querySelectorAll('[role="menuitem"]')];
		}

		it("promises editing only where the person builds, and keeps one read-only path", async () => {
			access.permissions = ["os:author"];
			access.roles = { [WORKSPACE_ID]: "build", [SECOND_WORKSPACE_ID]: "use" };
			outputsApi.library.mockResolvedValue({
				items: [
					deck(BUILD_DECK, "Board deck", WORKSPACE_ID),
					deck(USE_DECK, "Shared deck", SECOND_WORKSPACE_ID),
				],
				truncated: false,
			});
			const container = renderPage();
			await flush();

			const edit = container.querySelector<HTMLButtonElement>(
				'button[aria-label="Edit Board deck in Q3 planning"]',
			);
			expect(edit?.textContent).toBe("Edit");
			const viewOnly = container.querySelector<HTMLButtonElement>(
				'button[aria-label="Open Shared deck in Q3 planning"]',
			);
			expect(viewOnly?.textContent).toBe("Open");

			const items = await menuOf(container, "Board deck");
			const labels = items.map((item) => item.textContent?.trim());
			expect(labels.slice(0, 3)).toEqual([
				"Edit in workspace",
				"View read-only",
				"Open workspace",
			]);
			expect(labels).not.toContain("Open standalone");
			act(() => (items[1] as HTMLElement).click());
			expect(navigate).toHaveBeenLastCalledWith({
				to: "/outputs/$outputId",
				params: { outputId: BUILD_DECK },
				search: { view: "read" },
			});
		});

		it("never says Edit without author permission", async () => {
			access.roles = { [WORKSPACE_ID]: "build" };
			outputsApi.library.mockResolvedValue({
				items: [deck(BUILD_DECK, "Board deck", WORKSPACE_ID)],
				truncated: false,
			});
			const container = renderPage();
			await flush();
			expect(container.textContent).not.toContain("Edit");
			const labels = (await menuOf(container, "Board deck")).map((item) =>
				item.textContent?.trim(),
			);
			expect(labels.slice(0, 2)).toEqual([
				"Open in workspace",
				"View read-only",
			]);
		});
	});

	/**
	 * Every tile in the gallery looks the same, so every tile must behave the
	 * same. A workspace-less output cannot open into the workbench, but it has
	 * a durable detail route — its preview must reach that route rather than
	 * being the one silently inert card in an otherwise clickable grid.
	 */
	it("gives every gallery card a working open affordance, workspace or not", async () => {
		const orgOutputId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
		const archivedOutputId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
		outputsApi.library.mockResolvedValue({
			items: [
				libraryItem(),
				libraryItem({
					output: {
						...output,
						id: orgOutputId,
						workspaceId: null,
						kind: "presentation",
						title: "Investor Update Deck",
					},
					workspace: null,
					preview: {
						kind: "presentation",
						title: "August update",
						bullets: ["Revenue"],
						slideCount: 3,
					},
				}),
				libraryItem({
					output: { ...output, id: archivedOutputId, title: "Old plan" },
					workspace: {
						id: WORKSPACE_ID,
						name: "Archived planning",
						status: "archived",
					},
				}),
			],
			truncated: false,
		});
		const container = renderPage();
		await flush();

		const cards = [...container.querySelectorAll(".output-grid-card")];
		expect(cards).toHaveLength(3);
		expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual([
			"Open Weekly report in Q3 planning",
			"View Investor Update Deck read-only",
			"Open Old plan",
		]);

		for (const card of cards) {
			const open = card.querySelector<HTMLButtonElement>(".output-card-open");
			expect(open).not.toBeNull();
			act(() => open!.click());
		}
		expect(
			cards.map((card) => card.querySelector(".output-card-open")?.textContent),
		).toEqual(["Open", "View", "Open"]);

		expect(navigate.mock.calls.map(([call]) => call)).toEqual([
			{
				to: "/workspace/$workspaceId",
				params: { workspaceId: WORKSPACE_ID },
				search: { workpiece: `output:${OUTPUT_ID}`, pane: "workpiece" },
			},
			{
				to: "/outputs/$outputId",
				params: { outputId: orgOutputId },
				search: { view: "read" },
			},
			{ to: "/outputs/$outputId", params: { outputId: archivedOutputId } },
		]);
	});

	it("keeps revoked outputs visible but makes their content preview inert", async () => {
		outputsApi.library.mockResolvedValue({
			items: [
				libraryItem({
					preview: {
						kind: "unavailable",
						reason: "source_access_unavailable",
					},
				}),
			],
			truncated: false,
		});
		const container = renderPage();
		await flush();
		const card = container.querySelector(".output-grid-card") as HTMLElement;
		expect(card).not.toBeNull();
		expect(card.getAttribute("aria-disabled")).toBe("true");
		expect(card.getAttribute("role")).not.toBe("button");
		expect(container.textContent).toContain("Source access unavailable");
		expect(container.textContent).not.toContain("Weekly plan");
		expect(container.textContent).not.toContain("Share");
		act(() => card.click());
		expect(navigate).not.toHaveBeenCalled();
	});

	it("labels unavailable source content visibly in list layout", async () => {
		window.localStorage.setItem("tedix:outputs:layout:v1", "list");
		outputsApi.library.mockResolvedValue({
			items: [
				libraryItem({
					preview: {
						kind: "unavailable",
						reason: "source_access_unavailable",
					},
				}),
			],
			truncated: false,
		});
		const container = renderPage();
		await flush();
		const row = container.querySelector("li[aria-disabled='true']");
		expect(row).not.toBeNull();
		expect(row?.textContent).toContain("Source access unavailable");
		expect(row?.getAttribute("role")).not.toBe("button");
	});

	it("replaces a failed cold load with an actionable retry", async () => {
		outputsApi.library
			.mockRejectedValueOnce(new Error("API request timed out after 15000ms"))
			.mockResolvedValueOnce({ items: [libraryItem()], truncated: false });
		const container = renderPage();
		await flush();
		expect(container.querySelector('[data-slot="page"]')).not.toBeNull();

		expect(container.textContent).toContain("Files could not be loaded");
		expect(container.textContent).toContain(
			"API request timed out after 15000ms",
		);
		clickButton(container, "Retry");
		await flush();

		expect(outputsApi.library).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain("Weekly report");
	});

	it("renders bounded previews, provenance, format counts, and persists layout", async () => {
		outputsApi.library.mockResolvedValue({
			items: [
				libraryItem(),
				libraryItem({
					output: {
						...output,
						id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
						kind: "sheet",
						title: "Pipeline",
						createdByKind: "tedi",
						createdById: "tedi-1",
					},
					scope: "organization",
					workspace: {
						id: WORKSPACE_ID,
						name: "Archived planning",
						status: "archived",
					},
					preview: {
						kind: "sheet",
						columns: ["Deal", "Value"],
						rows: [["Acme", 1200]],
						rowCount: 1,
						columnCount: 2,
						sheetCount: 1,
					},
				}),
				libraryItem({
					output: {
						...output,
						id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
						kind: "presentation",
						title: "Board deck",
					},
					preview: {
						kind: "presentation",
						title: "Q3 priorities",
						bullets: ["Revenue", "Retention"],
						slideCount: 3,
					},
				}),
			],
			truncated: false,
		});
		const container = renderPage();
		await flush();

		expect(container.textContent).toContain("Weekly plan");
		expect(container.textContent).toContain("Acme");
		expect(container.textContent).toContain("Q3 priorities");
		expect(container.querySelector(".shadow-tedix-raised")).not.toBeNull();
		expect(container.textContent).toContain("Created by you");
		expect(container.textContent).toContain("Shared by a tedi");
		expect(container.textContent).toContain("Archived workspace");
		expect(container.textContent).toContain("Documents 1");
		expect(container.textContent).toContain("Sheets 1");
		expect(container.textContent).toContain("Slides 1");
		expect(container.textContent).toContain("2 blocks, updated");
		/**
		 * A library tile sits directly on the page canvas as a peer of a `Card`,
		 * so it takes the `Surface` card tier (12px) rather than a hand-rolled
		 * `rounded-lg border border-kumo-* bg-kumo-*`. Its preview clip must
		 * follow the same tier, or the top corners stop matching the frame.
		 */
		const gridCard = container.querySelector(".output-grid-card");
		expect(gridCard?.tagName).toBe("LI");
		expect(gridCard?.getAttribute("data-slot")).toBe("surface");
		expect(gridCard?.getAttribute("data-tier")).toBe("panel");
		expect(gridCard?.className).toContain("rounded-xl");
		expect(gridCard?.className).toContain("border-kumo-line");
		expect(gridCard?.className).toContain("bg-kumo-base");
		expect(gridCard?.className).not.toContain("rounded-lg");
		const gridPreview = gridCard?.querySelector(
			'[data-slot="output-grid-preview"]',
		);
		expect(
			gridCard?.querySelector(
				'[data-slot="icon-frame"][data-appearance="outline"][data-size="sm"]',
			),
		).not.toBeNull();
		expect(gridPreview?.className).toContain("rounded-t-xl");
		expect(gridPreview?.className).not.toContain("rounded-t-lg");
		expect(gridPreview?.className).toContain("aspect-video");
		expect(gridPreview?.className).not.toContain("sm:aspect-[4/3]");
		const typeTabs = container.querySelectorAll('[role="tab"]');
		expect(typeTabs).toHaveLength(7);
		const typeTabList = container.querySelector(
			'[role="tablist"][aria-label="Filter by type"]',
		);
		expect(typeTabList?.getAttribute("data-variant")).toBe("filter");
		expect(typeTabList?.className).toContain("overflow-x-auto");
		expect(
			container.querySelector('[data-kumo-part="overflow-control"]'),
		).toBeNull();
		expect(typeTabs[0]?.getAttribute("aria-selected")).toBe("true");
		act(() => (typeTabs[3] as HTMLButtonElement).click());
		expect(typeTabs[3]?.getAttribute("aria-selected")).toBe("true");
		expect(container.textContent).toContain("Board deck");
		expect(container.textContent).not.toContain("Weekly report");
		expect(container.querySelector("ul")?.className).toContain("grid-cols-1");
		expect(container.querySelector("ul")?.className).toContain(
			"sm:grid-cols-2",
		);
		expect(container.querySelector("ul")?.className).toContain(
			"xl:grid-cols-3",
		);
		expect(container.querySelector("ul")?.className).not.toContain(
			"lg:grid-cols-4",
		);
		expect(container.querySelector("ul")?.className).not.toContain("sm:px-3");
		const listButton = container.querySelector(
			'button[aria-pressed="false"]',
		) as HTMLButtonElement;
		expect(listButton.getAttribute("aria-label")).toBe("List view");
		act(() => listButton.click());
		expect(listButton.getAttribute("aria-pressed")).toBe("true");
		expect(
			container
				.querySelector('button[aria-pressed="false"]')
				?.getAttribute("aria-label"),
		).toBe("Grid view");
		expect(window.localStorage.getItem("tedix:outputs:layout:v1")).toBe("list");
		expect(
			container.querySelector(
				'[data-slot="icon-frame"][data-appearance="outline"][data-size="md"]',
			),
		).not.toBeNull();
	});

	it("progressively reveals a large output library", async () => {
		outputsApi.library.mockResolvedValue({
			items: Array.from({ length: 25 }, (_, index) =>
				libraryItem({
					output: {
						...output,
						id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`,
						title: `Output ${index + 1}`,
					},
				}),
			),
			truncated: false,
		});
		const container = renderPage();
		await flush();

		expect(container.querySelectorAll(".output-grid-card")).toHaveLength(20);
		expect(container.textContent).toContain("Showing 20 of 25 items");
		clickButton(container, "Show more");
		expect(container.querySelectorAll(".output-grid-card")).toHaveLength(25);
		expect(container.textContent).toContain("Showing 25 of 25 items");
	});
});
