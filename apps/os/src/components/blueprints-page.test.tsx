import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintRevision } from "@tedix/api-contract/schemas/os-blueprints";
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

const blueprintsApi = vi.hoisted(() => ({
	list: vi.fn(),
	create: vi.fn(),
	get: vi.fn(),
	revisions: vi.fn().mockResolvedValue({
		currentRevisionId: null,
		revisions: [],
	}),
	revise: vi.fn(),
	publish: vi.fn(),
	instantiate: vi.fn(),
	preflight: vi.fn(),
	setVisibility: vi.fn(),
	setFeatured: vi.fn(),
	gallery: vi.fn(),
	galleryPage: vi.fn().mockRejectedValue(new Error("not loaded")),
	instantiateFromGallery: vi.fn(),
	export: vi.fn(),
	import: vi.fn(),
	archive: vi.fn(),
	restore: vi.fn(),
	delete: vi.fn(),
}));

const settingsApi = vi.hoisted(() => ({ getContext: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { blueprints: blueprintsApi },
		userSettings: settingsApi,
	},
}));

import {
	definitionToDraft,
	draftToDefinition,
} from "./blueprint-definition-editor";
import { BlueprintsPage } from "./blueprints-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BLUEPRINT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const REVISION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const baseDefinition: OsBlueprintDefinition = {
	gadgets: [
		{
			name: "Report",
			manifest: {
				capabilities: ["outputs.write"],
				entry: "gadgets/report.tsx",
			},
		},
	],
	requirements: {
		version: 1,
		skills: [
			{
				role: "skill",
				skillId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
				slug: "weekly-digest",
				revision: 4,
				workflowSha256: null,
			},
		],
		connections: [],
		policies: [{ scope: "organization", slug: "approval-finance", version: 1 }],
		runtime: null,
		layout: null,
		outputs: [],
	},
};

function blueprintFixture(
	overrides: Partial<OsBlueprintWithVisibility> = {},
): OsBlueprintWithVisibility {
	return {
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
		...overrides,
	};
}

function revisionFixture(
	overrides: Partial<OsBlueprintRevision> = {},
): OsBlueprintRevision {
	return {
		id: REVISION_ID,
		organizationId: "org-1",
		blueprintId: BLUEPRINT_ID,
		revision: 2,
		definition: baseDefinition,
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-08-10T10:00:00.000Z",
		publishedAt: null,
		...overrides,
	};
}

const cleanups: Array<() => void> = [];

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
				<BlueprintsPage />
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

function findButton(container: Element, label: string): HTMLButtonElement {
	const match = [...container.querySelectorAll("button")].find((button) =>
		(button.textContent ?? "").includes(label),
	);
	if (!match) throw new Error(`button not found: ${label}`);
	return match;
}

function click(element: Element) {
	if (!(element instanceof HTMLElement))
		throw new Error("click target missing");
	act(() => {
		element.click();
	});
}

function fieldByLabel(
	container: Element,
	label: string,
): HTMLInputElement | HTMLTextAreaElement {
	const node = container.querySelector(`[aria-label="${label}"]`);
	const field =
		node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
			? node
			: node?.querySelector("input, textarea");
	if (!(
		field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
	)) {
		throw new Error(`field not found: ${label}`);
	}
	return field;
}

/** Prototype-setter write + input event so React's value tracker sees the change. */
function setFieldValue(
	field: HTMLInputElement | HTMLTextAreaElement,
	value: string,
) {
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
	for (const mock of Object.values(blueprintsApi)) {
		mock.mockReset();
	}
	settingsApi.getContext.mockReset();
	settingsApi.getContext.mockResolvedValue({
		authority: { permissions: ["os:admin"] },
	});
});

afterEach(() => {
	while (cleanups.length > 0) {
		cleanups.pop()?.();
	}
});

it("shows a readable version history failure and retries the read", async () => {
	blueprintsApi.list.mockResolvedValue({
		items: [blueprintFixture()],
		truncated: false,
	});
	blueprintsApi.get.mockResolvedValue({
		blueprint: blueprintFixture(),
		currentRevision: revisionFixture(),
	});
	blueprintsApi.revisions
		.mockRejectedValueOnce(new Error("Malformed Orpc Error Response"))
		.mockResolvedValueOnce({
			currentRevisionId: REVISION_ID,
			revisions: [revisionFixture()],
		});
	const container = renderPage();
	await flush();
	click(findButton(container, "Reporting workspace"));
	await flush();

	const failure = container.querySelector('[data-slot="load-error"]');
	expect(failure?.textContent).toContain(
		"Template versions could not be loaded.",
	);
	expect(failure?.textContent).not.toContain("Malformed Orpc Error Response");
	click(findButton(failure!, "Retry"));
	await flush();

	expect(container.querySelector('[data-slot="load-error"]')).toBeNull();
	expect(
		container.querySelector('[data-slot="blueprint-versions"]')?.textContent,
	).toContain("Version 2");
	expect(blueprintsApi.revisions).toHaveBeenCalledTimes(2);
});

describe("definition draft mapping", () => {
	it("preserves runtime files, settings and grants while editing a saved template", () => {
		const definition = {
			gadgets: [
				{
					name: "Counter",
					manifest: {
						entry: "tedix:runtime/v1",
						capabilities: [],
						config: { version: 1, settings: { label: "Counter" } },
						resourceGrants: [{ slot: "sheet", operations: ["outputs.read"] }],
						notes: "Remove me",
					},
					files: {
						"server.js": "export class App {}",
						"client.js": "render()",
					},
				},
			],
			requirements: null,
		};
		const draft = definitionToDraft(definition);
		draft.gadgets[0]!.name = "Renamed counter";
		draft.gadgets[0]!.notes = "";
		const saved = draftToDefinition(draft);
		expect(saved.gadgets[0]).toEqual({
			...definition.gadgets[0],
			name: "Renamed counter",
			manifest: { ...definition.gadgets[0]!.manifest, notes: undefined },
		});
	});
});

describe("definition editing", () => {
	it("emits the revise payload built from the edited draft with the CAS guard", async () => {
		blueprintsApi.list.mockResolvedValue({
			items: [blueprintFixture()],
			truncated: false,
		});
		blueprintsApi.get.mockResolvedValue({
			blueprint: blueprintFixture(),
			currentRevision: revisionFixture({ revision: 2 }),
		});
		blueprintsApi.revise.mockResolvedValue({
			blueprint: blueprintFixture(),
			revision: revisionFixture({ revision: 3 }),
		});
		const container = renderPage();
		await flush();

		click(findButton(container, "Reporting workspace"));
		await flush();

		setFieldValue(fieldByLabel(container, "App 1 name"), "Report v2");
		click(findButton(container, "Save definition"));
		await flush();

		expect(blueprintsApi.revise).toHaveBeenCalledWith({
			blueprintId: BLUEPRINT_ID,
			definition: {
				gadgets: [
					{
						name: "Report v2",
						manifest: {
							capabilities: ["outputs.write"],
							entry: "gadgets/report.tsx",
						},
					},
				],
				requirements: baseDefinition.requirements,
			},
			expectedRevision: 2,
		});
	});
});
