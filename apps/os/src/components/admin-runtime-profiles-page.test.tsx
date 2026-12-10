import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RuntimeProfile } from "@tedix/api-contract/schemas/control-plane";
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

const controlPlaneApi = vi.hoisted(() => ({
	listRuntimeProfiles: vi.fn(),
	listRuntimeProfileRevisions: vi.fn(),
	diffRuntimeProfileRevisions: vi.fn(),
	rollbackRuntimeProfileRevision: vi.fn(),
	createRuntimeProfile: vi.fn(),
	publishRuntimeProfileRevision: vi.fn(),
}));
const tedisApi = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: { controlPlane: controlPlaneApi, tedis: tedisApi },
}));

import { AdminRuntimeProfilesPage } from "./admin-runtime-profiles-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "11111111-1111-4111-8111-111111111111";
const REVISION = (version: number): RuntimeProfile => ({
	id: `rev-${version}`,
	organizationId: "org",
	name: "Default runtime",
	slug: "default-runtime",
	description: null,
	scope: "organization",
	status: "active",
	version,
	supersedesRevisionId: version > 1 ? `rev-${version - 1}` : null,
	rollbackOfRevisionId: null,
	changeSummary: `Change ${version}`,
	publishedAt: "2026-12-01T08:00:00.000Z",
	publishedBy: null,
	config: {},
	createdAt: "2026-12-01T08:00:00.000Z",
	updatedAt: "2026-12-01T08:00:00.000Z",
});
const v1 = REVISION(1);
const v2 = REVISION(2);

const cleanups: Array<() => void> = [];
const byLabel = (label: string) =>
	document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const buttonNamed = (root: ParentNode, name: string) =>
	Array.from(root.querySelectorAll("button")).find(
		(button) => button.textContent === name,
	);
function fieldLabelled(text: string): HTMLInputElement | HTMLTextAreaElement {
	const label = Array.from(document.body.querySelectorAll("label")).find(
		(candidate) => candidate.textContent === text,
	);
	const el = label?.htmlFor ? document.getElementById(label.htmlFor) : null;
	if (!el) throw new Error(`${text} field not rendered`);
	return el as HTMLInputElement | HTMLTextAreaElement;
}
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
	const proto =
		el instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	await act(async () => {
		setter?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
function render() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<AdminRuntimeProfilesPage />
			</QueryClientProvider>,
		),
	);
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
		...Object.values(controlPlaneApi),
		...Object.values(tedisApi),
	])
		mock.mockReset();
	controlPlaneApi.listRuntimeProfiles.mockResolvedValue({ data: [v2] });
	controlPlaneApi.listRuntimeProfileRevisions.mockResolvedValue({
		data: [v2, v1],
	});
	controlPlaneApi.diffRuntimeProfileRevisions.mockResolvedValue({
		fromRevisionId: v1.id,
		toRevisionId: v2.id,
		changes: [{ path: "$.model", kind: "changed", before: "a", after: "b" }],
	});
	controlPlaneApi.rollbackRuntimeProfileRevision.mockResolvedValue(REVISION(3));
	tedisApi.list.mockResolvedValue({
		data: [
			{
				id: TEDI_ID,
				name: "cto",
				displayName: "CTO Tedi",
				runtimeProfileId: v2.id,
			},
		],
	});
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	document.body.innerHTML = "";
});

describe("AdminRuntimeProfilesPage", () => {
	it("diffs two revisions and restores an older one for the pinned tedi", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<AdminRuntimeProfilesPage />
				</QueryClientProvider>,
			),
		);
		cleanups.push(() => {
			act(() => root.unmount());
			container.remove();
		});
		await flush();
		expect(container.textContent).toContain("Default runtime");

		await act(async () => buttonNamed(container, "Versions")?.click());
		await flush();
		await act(async () => byLabel("Compare version 2")?.click());
		await act(async () => byLabel("Compare version 1")?.click());
		await flush();
		expect(controlPlaneApi.diffRuntimeProfileRevisions).toHaveBeenCalledWith(
			{ id: v1.id, otherId: v2.id },
			expect.anything(),
		);
		expect(
			byLabel("Changes from version 1 to version 2")?.textContent,
		).toContain("Changedmodel");

		await act(async () => buttonNamed(container, "Restore")?.click());
		await flush();
		const dialog = document.querySelector('[role="alertdialog"]');
		expect(dialog?.textContent).toContain("Restore version 1?");
		await act(async () => buttonNamed(dialog!, "Restore")?.click());
		await flush();
		expect(controlPlaneApi.rollbackRuntimeProfileRevision).toHaveBeenCalledWith(
			{
				id: v2.id,
				targetRevisionId: v1.id,
				tediId: TEDI_ID,
				expectedVersion: 2,
				changeSummary: "Restored version 1",
			},
		);
		expect(container.textContent).toContain("Restored as version 3.");
	});

	it("creates a profile and publishes an edited version that appears in its open version list", async () => {
		const v3 = REVISION(3);
		controlPlaneApi.createRuntimeProfile.mockResolvedValue(v1);
		controlPlaneApi.publishRuntimeProfileRevision.mockImplementation(
			async () => {
				controlPlaneApi.listRuntimeProfiles.mockResolvedValue({ data: [v3] });
				controlPlaneApi.listRuntimeProfileRevisions.mockResolvedValue({
					data: [v3, v2, v1],
				});
				return v3;
			},
		);
		const container = render();
		await flush();

		await act(async () =>
			buttonNamed(container, "New runtime profile")?.click(),
		);
		await type(fieldLabelled("Name"), "Fast runtime");
		await type(fieldLabelled("Slug"), "fast");
		await type(fieldLabelled("Config (JSON)"), '{ "model": "small" }');
		await act(async () => buttonNamed(document.body, "Create")?.click());
		await flush();
		expect(controlPlaneApi.createRuntimeProfile).toHaveBeenCalledWith({
			name: "Fast runtime",
			slug: "fast",
			description: undefined,
			config: { model: "small" },
		});

		await act(async () => buttonNamed(container, "Versions")?.click());
		await flush();
		await act(async () => buttonNamed(container, "Publish version")?.click());
		await type(fieldLabelled("Config (JSON)"), '{ "model": "large" }');
		await type(fieldLabelled("What changed (optional)"), "Bigger model");
		await act(async () => buttonNamed(document.body, "Publish")?.click());
		await flush();
		expect(controlPlaneApi.publishRuntimeProfileRevision).toHaveBeenCalledWith({
			id: v2.id,
			expectedVersion: 2,
			changeSummary: "Bigger model",
			name: "Default runtime",
			description: null,
			config: { model: "large" },
			status: undefined,
			acknowledgeDependents: undefined,
		});
		expect(
			container.querySelector('[aria-label="Default runtime versions"]')
				?.textContent,
		).toContain("Version 3");
	});
});
