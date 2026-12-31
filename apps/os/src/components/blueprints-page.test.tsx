import type { OsBlueprintPreflight } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import type { OsBlueprintRevision } from "@tedix/api-contract/schemas/os-blueprints";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BlueprintsPage } from "./blueprints-page";
import { WorkspaceTemplateStarters } from "./workspace-template-starters";

const blueprintsApi = vi.hoisted(() => ({
	list: vi.fn(),
	gallery: vi.fn(),
	galleryPage: vi.fn(),
	galleryStarter: vi.fn(),
	instantiateFromGallery: vi.fn(),
	get: vi.fn(),
	preflight: vi.fn(),
	revisions: vi.fn(),
	revise: vi.fn(),
}));
const getContext = vi.hoisted(() => vi.fn());
const navigate = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigate,
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			blueprints: blueprintsApi,
			outputs: {
				library: vi.fn(async () => ({ items: [], truncated: false })),
			},
			workspaces: {
				list: vi.fn(async () => ({ items: [], truncated: false })),
			},
		},
		userSettings: { getContext },
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BLUEPRINT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REVISION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const blueprint: OsBlueprintWithVisibility = {
	id: BLUEPRINT_ID,
	organizationId: "org-1",
	name: "Reporting workspace",
	description: "Weekly reporting pod",
	status: "draft",
	visibility: "org",
	currentRevisionId: REVISION_ID,
	lineage: null,
	createdByKind: "user",
	createdById: "user-1",
	createdAt: "2026-08-01T10:00:00.000Z",
	updatedAt: "2026-08-12T10:00:00.000Z",
};

const galleryItem = {
	id: BLUEPRINT_ID,
	name: "Sheet Analytics Dashboard",
	description: null,
	organizationName: "Starter publisher",
	gadgetCount: 1,
	previewApps: [{ name: "Sheet Analytics" }],
	featured: false,
	publishedAt: blueprint.updatedAt,
};

const reportApp = {
	name: "Report",
	manifest: {
		entry: "tedix:runtime/v1",
		capabilities: ["outputs.read"],
		config: { version: 1, settings: { label: "Report" } },
		resourceGrants: [{ slot: "sheet", operations: ["outputs.read"] }],
	},
	files: { "server.js": "export class App {}", "client.js": "render()" },
};

const currentRevision: OsBlueprintRevision = {
	id: REVISION_ID,
	organizationId: "org-1",
	blueprintId: BLUEPRINT_ID,
	revision: 2,
	definition: {
		gadgets: [
			{ ...reportApp, manifest: { ...reportApp.manifest, notes: "Old notes" } },
		],
		requirements: {
			version: 1,
			skills: [],
			connections: [],
			policies: [
				{ scope: "organization", slug: "approval-finance", version: 1 },
			],
			runtime: null,
			layout: null,
			outputs: [],
		},
	},
	createdByKind: "user",
	createdById: "user-1",
	createdAt: "2026-08-10T10:00:00.000Z",
	publishedAt: null,
};

const cleanups: Array<() => void> = [];

function renderPage(
	props: Parameters<typeof BlueprintsPage>[0] = {},
): HTMLElement {
	return render(<BlueprintsPage {...props} />);
}

function render(page: ReactNode): HTMLElement {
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
			<QueryClientProvider client={client}>{page}</QueryClientProvider>,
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

function findButton(container: Element, label: string): HTMLButtonElement {
	const match = [...container.querySelectorAll("button")].find((button) =>
		(button.textContent ?? "").includes(label),
	);
	if (!match) throw new Error(`button not found: ${label}`);
	return match;
}

async function openTemplate() {
	const container = renderPage();
	await flush();
	act(() => findButton(container, "Reporting workspace").click());
	await flush();
	return container;
}

/** Prototype-setter write + input event so React's value tracker sees the change. */
function setFieldValue(container: Element, label: string, value: string) {
	const field = container.querySelector(
		`input[aria-label="${label}"], textarea[aria-label="${label}"]`,
	);
	if (!(
		field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
	)) {
		throw new Error(`field not found: ${label}`);
	}
	const proto =
		field instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	if (!setter) throw new Error("value setter missing");
	act(() => {
		setter.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	getContext.mockResolvedValue({
		authority: {
			permissions: ["os:read", "os:author", "os:publish", "os:admin"],
		},
	});
	blueprintsApi.gallery.mockResolvedValue({ items: [galleryItem] });
	blueprintsApi.list.mockResolvedValue({
		items: [blueprint],
		truncated: false,
	});
	blueprintsApi.get.mockResolvedValue({ blueprint, currentRevision });
	blueprintsApi.revisions.mockResolvedValue({
		currentRevisionId: REVISION_ID,
		revisions: [currentRevision],
	});
});

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

it("shows a readable version history failure and retries the read", async () => {
	blueprintsApi.revisions.mockRejectedValueOnce(
		new Error("Malformed Orpc Error Response"),
	);
	const container = await openTemplate();

	const failure = container.querySelector('[role="alert"]');
	expect(failure?.textContent).toContain(
		"Template versions could not be loaded.",
	);
	expect(failure?.textContent).not.toContain("Malformed Orpc Error Response");
	act(() => findButton(failure!, "Try again").click());
	await flush();

	expect(
		container.querySelector('button[aria-label="Export version 2"]'),
	).not.toBeNull();
});

it("saves edits against the loaded revision without dropping runtime data", async () => {
	blueprintsApi.revise.mockResolvedValue({
		blueprint,
		revision: { ...currentRevision, revision: 3 },
	});
	const container = await openTemplate();

	setFieldValue(container, "App 1 name", "Report v2");
	setFieldValue(container, "App 1 notes", "");
	act(() => findButton(container, "Save definition").click());
	await flush();

	expect(blueprintsApi.revise).toHaveBeenCalledWith({
		blueprintId: BLUEPRINT_ID,
		definition: {
			gadgets: [{ ...reportApp, name: "Report v2" }],
			requirements: currentRevision.definition.requirements,
		},
		expectedRevision: 2,
	});
});

it("previews template additions and prevents creation when setup is blocked", async () => {
	blueprintsApi.get.mockResolvedValue({
		blueprint: { ...blueprint, status: "published" },
		currentRevision: { ...currentRevision, publishedAt: blueprint.updatedAt },
	});
	blueprintsApi.preflight.mockResolvedValue({
		preflight: {
			blueprintId: BLUEPRINT_ID,
			revisionId: REVISION_ID,
			revision: currentRevision.revision,
			status: "blocked",
			instantiateAllowed: false,
			targetTediId: null,
			requirements: currentRevision.definition.requirements ?? null,
			decisions: [],
			blockingReasons: ["Required policy is missing"],
			consentReasons: [],
			configurationReasons: [],
			resolvedAt: currentRevision.createdAt,
		} satisfies OsBlueprintPreflight,
	});
	const container = await openTemplate();
	setFieldValue(container, "Workspace name", "Weekly report");

	expect(
		container.querySelector('[data-testid="blueprint-will-add"]')?.textContent,
	).toContain("Apps: Report");
	expect(container.textContent).toContain("Pinned requirements need attention");
	expect(findButton(container, "Create workspace").disabled).toBe(true);
});

it("offers a member the existing workspace path without asking for a name", async () => {
	getContext.mockResolvedValue({
		authority: { permissions: ["os:read", "os:author"] },
	});
	blueprintsApi.galleryStarter.mockResolvedValue({ starter: galleryItem });
	const container = renderPage({ install: BLUEPRINT_ID });
	await flush();

	expect(container.textContent).toContain("Ask an organization admin");
	expect(container.textContent).toContain("+ New → App");
	expect(container.querySelector('a[href="/workspaces"]')?.textContent).toBe(
		"Browse workspaces",
	);
	expect(
		container.querySelector('input[aria-label^="Workspace name"]'),
	).toBeNull();
	expect(container.querySelector('button[type="submit"]')).toBeNull();
	expect(blueprintsApi.instantiateFromGallery).not.toHaveBeenCalled();
});

it("does not offer the app path for a one-app template that requires a whole workspace", async () => {
	getContext.mockResolvedValue({
		authority: { permissions: ["os:read", "os:author"] },
	});
	blueprintsApi.galleryStarter.mockRejectedValue({
		code: "UNPROCESSABLE_CONTENT",
	});
	const container = renderPage({ initialView: "explore" });
	await flush();

	expect(container.textContent).toContain("Ask an organization admin");
	expect(container.querySelector('a[href="/workspaces"]')).toBeNull();
});

it.each(
	[[], ["copied-app"], ["copied-app", "another-app"]].map((ids) => ({ ids })),
)(
	"links to the workspace after installing apps $ids, with a direct app link only for one copy",
	async ({ ids }) => {
		blueprintsApi.galleryPage.mockResolvedValue({
			blueprint: {
				apps: galleryItem.previewApps,
				needs: { outputs: [], skills: [], resources: [] },
				sheetInputs: [],
			},
		});
		blueprintsApi.instantiateFromGallery.mockResolvedValue({
			workspace: { id: "new-workspace", name: "Weekly report" },
			gadgets: ids.map((id) => ({ gadget: { id } })),
		});
		const container = renderPage({ initialView: "explore" });
		await flush();

		setFieldValue(
			container,
			`Workspace name for ${galleryItem.name}`,
			"Weekly report",
		);
		act(() => findButton(container, "Create workspace").click());
		await flush();

		expect(blueprintsApi.instantiateFromGallery).toHaveBeenCalledWith({
			blueprintId: BLUEPRINT_ID,
			workspaceName: "Weekly report",
			sheetInputs: [],
		});
		expect(
			container.querySelector('a[href="/workspace/new-workspace"]')
				?.textContent,
		).toBe("Open workspace");
		expect(container.textContent).not.toContain("new-workspace");
		const appLink = [...container.querySelectorAll("a")].find(
			(link) => link.textContent === "Open app",
		);
		if (ids.length === 1) {
			expect(appLink?.pathname).toBe("/workspace/new-workspace");
			expect(new URLSearchParams(appLink?.search).get("workpiece")).toBe(
				"gadget:copied-app",
			);
			expect(new URLSearchParams(appLink?.search).get("pane")).toBe(
				"workpiece",
			);
		} else {
			expect(appLink).toBeUndefined();
		}
	},
);

it.each([true, false])(
	"opens sheet setup before installing a workspace starter (sample available: %s)",
	async (sampleAvailable) => {
		blueprintsApi.galleryPage.mockResolvedValue({
			blueprint: {
				apps: galleryItem.previewApps,
				needs: {
					outputs: [],
					skills: [],
					resources: [{ label: "Data sheet", providerId: "tedix" }],
				},
				sheetInputs: [{ slot: "sheet", label: "Data sheet", sampleAvailable }],
			},
		});
		blueprintsApi.instantiateFromGallery.mockResolvedValue({
			workspace: { id: "new-workspace", name: "Weekly report" },
			gadgets: [{ gadget: { id: "copied-app" } }],
		});
		const list = render(<WorkspaceTemplateStarters onCreated={vi.fn()} />);
		await flush();
		act(() => findButton(list, "Use this template").click());
		await flush();

		expect(blueprintsApi.instantiateFromGallery).not.toHaveBeenCalled();
		expect(navigate).toHaveBeenCalledWith({
			to: "/blueprints",
			search: { view: "explore", install: BLUEPRINT_ID },
		});

		const setup = renderPage({ install: BLUEPRINT_ID });
		await flush();
		setFieldValue(
			setup,
			`Workspace name for ${galleryItem.name}`,
			"Weekly report",
		);
		const create = findButton(setup, "Create workspace");
		expect(setup.textContent).toContain("The new workspace gets a copy");
		expect(setup.textContent).toContain("No sheets were found");
		expect(create.disabled).toBe(!sampleAvailable);
		act(() => create.click());
		await flush();

		if (sampleAvailable) {
			expect(setup.textContent).toContain("Open app");
			expect(
				blueprintsApi.instantiateFromGallery,
			).toHaveBeenCalledExactlyOnceWith({
				blueprintId: BLUEPRINT_ID,
				workspaceName: "Weekly report",
				sheetInputs: [{ slot: "sheet", source: "sample" }],
			});
		} else {
			expect(blueprintsApi.instantiateFromGallery).not.toHaveBeenCalled();
		}
	},
);

it("creates and opens a starter workspace in one click when no inputs are required", async () => {
	blueprintsApi.galleryPage.mockResolvedValue({
		blueprint: { needs: { resources: [] }, sheetInputs: [] },
	});
	blueprintsApi.instantiateFromGallery.mockResolvedValue({
		workspace: { id: "new-workspace", name: galleryItem.name },
	});
	const onCreated = vi.fn();
	const list = render(<WorkspaceTemplateStarters onCreated={onCreated} />);
	await flush();
	act(() => findButton(list, "Use this template").click());
	await flush();

	expect(blueprintsApi.instantiateFromGallery).toHaveBeenCalledExactlyOnceWith({
		blueprintId: BLUEPRINT_ID,
		workspaceName: galleryItem.name,
	});
	expect(onCreated).toHaveBeenCalledWith("new-workspace");
	expect(navigate).not.toHaveBeenCalled();
});

it("previews starter content and asks for a start date and buddy before creating", async () => {
	const starterPreview = {
		revisionId: REVISION_ID,
		documents: ["First-week checklist"],
		tasks: ["Set up your tools"],
	};
	blueprintsApi.galleryPage.mockResolvedValue({
		blueprint: {
			apps: [],
			needs: { outputs: [], skills: [], resources: [] },
			sheetInputs: [],
			starterPreview,
		},
	});
	blueprintsApi.instantiateFromGallery.mockResolvedValue({
		workspace: { id: "new-workspace", name: "Next onboarding" },
		gadgets: [],
	});
	const list = render(<WorkspaceTemplateStarters onCreated={vi.fn()} />);
	await flush();
	act(() => findButton(list, "Use this template").click());
	await flush();
	expect(blueprintsApi.instantiateFromGallery).not.toHaveBeenCalled();

	const setup = renderPage({ install: BLUEPRINT_ID });
	await flush();
	setFieldValue(
		setup,
		`Workspace name for ${galleryItem.name}`,
		"Next onboarding",
	);
	expect(setup.textContent).toContain("First-week checklist");
	expect(setup.textContent).toContain("Onboarding setup");
	expect(setup.textContent).toContain("New tasks:");
	expect(setup.textContent).toContain("Set up your tools");
	const create = findButton(setup, "Create workspace");
	expect(create.disabled).toBe(true);

	const fill = (label: string, value: string) => {
		const input = [...setup.querySelectorAll("label")]
			.find((element) => element.textContent?.startsWith(label))
			?.querySelector("input");
		if (!input) throw new Error(`field not found: ${label}`);
		const setter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set;
		act(() => {
			setter?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};
	fill("Start date", "2027-01-11");
	fill("Buddy", "Jamie");
	expect(create.disabled).toBe(false);
	act(() => create.click());
	await flush();
	expect(blueprintsApi.instantiateFromGallery).toHaveBeenCalledExactlyOnceWith({
		blueprintId: BLUEPRINT_ID,
		workspaceName: "Next onboarding",
		starterSetup: {
			revisionId: REVISION_ID,
			startDate: "2027-01-11",
			buddy: "Jamie",
		},
		sheetInputs: [],
	});
});
