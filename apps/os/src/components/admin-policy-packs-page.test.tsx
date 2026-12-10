import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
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
	listPolicyPacks: vi.fn(),
	listPolicyPackRevisions: vi.fn(),
	activatePolicyPackRevision: vi.fn(),
	deletePolicyPack: vi.fn(),
	createPolicyPack: vi.fn(),
	publishPolicyPackRevision: vi.fn(),
}));
const tedisApi = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: { controlPlane: controlPlaneApi, tedis: tedisApi },
}));
vi.mock("@/lib/use-os-preferences", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/use-os-preferences")>()),
	useOsOperationalContext: () => ({ data: { organization: { id: ORG_ID } } }),
}));

import { AdminPolicyPacksPage } from "./admin-policy-packs-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ORG_ID = "22222222-2222-4222-8222-222222222222";
const TEDI_ID = "11111111-1111-4111-8111-111111111111";
const REVISION = (version: number): PolicyPack => ({
	id: `33333333-3333-4333-8333-33333333333${version}`,
	organizationId: ORG_ID,
	name: "Default policy",
	slug: "default-policy",
	description: null,
	scope: "organization",
	target: "tedi",
	status: "active",
	version,
	supersedesRevisionId: null,
	rollbackOfRevisionId: null,
	changeSummary: `Change ${version}`,
	publishedAt: "2026-12-01T08:00:00.000Z",
	publishedBy: null,
	definition: {},
	createdAt: "2026-12-01T08:00:00.000Z",
	updatedAt: "2026-12-01T08:00:00.000Z",
});
const v1 = REVISION(1);
const v2 = REVISION(2);

const cleanups: Array<() => void> = [];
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
				<AdminPolicyPacksPage />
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
	controlPlaneApi.listPolicyPacks.mockResolvedValue({ data: [v2] });
	controlPlaneApi.listPolicyPackRevisions.mockResolvedValue({
		data: [v2, v1],
	});
	controlPlaneApi.activatePolicyPackRevision.mockResolvedValue({
		bindingApplied: true,
		revisionId: v2.id,
		currentRevisionId: v2.id,
		configInvalidated: true,
		reconciled: true,
		cronSync: null,
		error: null,
	});
	tedisApi.list.mockResolvedValue({
		data: [
			{
				id: TEDI_ID,
				name: "cto",
				displayName: "CTO Tedi",
				policyPackId: v1.id,
			},
		],
	});
});

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	document.body.innerHTML = "";
});

describe("AdminPolicyPacksPage", () => {
	it("lists packs and versions and activates a version for a tedi", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<AdminPolicyPacksPage />
				</QueryClientProvider>,
			),
		);
		cleanups.push(() => {
			act(() => root.unmount());
			container.remove();
		});
		await flush();
		expect(container.textContent).toContain("Default policy");

		await act(async () => buttonNamed(container, "Versions")?.click());
		await flush();
		expect(controlPlaneApi.listPolicyPackRevisions).toHaveBeenCalledWith(
			{ id: v2.id },
			expect.anything(),
		);
		expect(container.textContent).toContain("Version 2");
		expect(container.textContent).toContain("Version 1");
		expect(container.textContent).toContain("In use by CTO Tedi");

		await act(async () => buttonNamed(container, "Activate")?.click());
		await flush();
		const dialog = document.querySelector('[role="alertdialog"]');
		expect(dialog?.textContent).toContain("Activate version 2?");
		await act(async () =>
			dialog?.querySelector<HTMLElement>('[role="radio"]')?.click(),
		);
		await flush();
		await act(async () => buttonNamed(dialog!, "Activate")?.click());
		await flush();
		expect(controlPlaneApi.activatePolicyPackRevision).toHaveBeenCalledWith({
			id: v2.id,
			organizationId: ORG_ID,
			tediId: TEDI_ID,
			expectedRevisionId: v1.id,
			changeReason: "Activated Default policy version 2 for CTO Tedi",
		});
		expect(container.textContent).toContain("CTO Tedi now uses version 2.");
	});

	it("archives a pack in use only after the admin confirms its dependents", async () => {
		controlPlaneApi.deletePolicyPack
			.mockRejectedValueOnce(
				Object.assign(new Error("in use"), {
					data: {
						code: "ROW_IN_USE",
						dependents: [{ key: "tedi:cto", label: "CTO Tedi uses it" }],
					},
				}),
			)
			.mockResolvedValueOnce({ success: true });
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<AdminPolicyPacksPage />
				</QueryClientProvider>,
			),
		);
		cleanups.push(() => {
			act(() => root.unmount());
			container.remove();
		});
		await flush();
		await act(async () => buttonNamed(container, "Archive")?.click());
		await act(async () =>
			Array.from(document.body.querySelectorAll("button"))
				.filter((button) => button.textContent === "Archive")
				.at(-1)
				?.click(),
		);
		await flush();
		expect(controlPlaneApi.deletePolicyPack).toHaveBeenLastCalledWith({
			id: v2.id,
			acknowledgeDependents: undefined,
		});
		expect(document.body.textContent).toContain("CTO Tedi uses it");
		await act(async () =>
			buttonNamed(document.body, "Archive anyway")?.click(),
		);
		await flush();
		expect(controlPlaneApi.deletePolicyPack).toHaveBeenLastCalledWith({
			id: v2.id,
			acknowledgeDependents: ["tedi:cto"],
		});
	});

	it("creates a pack, shows the server's refusal, and publishes an archiving version only after the admin confirms its dependents", async () => {
		controlPlaneApi.createPolicyPack
			.mockRejectedValueOnce(
				Object.assign(new Error("Model route policy is invalid"), {
					data: {
						errors: [{ code: "bad_route", message: "Unknown model" }],
					},
				}),
			)
			.mockResolvedValueOnce({ ...v1, id: "new-pack" });
		controlPlaneApi.publishPolicyPackRevision
			.mockRejectedValueOnce(
				Object.assign(new Error("in use"), {
					data: {
						code: "ROW_IN_USE",
						dependents: [{ key: "tedi:cto", label: "CTO Tedi uses it" }],
					},
				}),
			)
			.mockResolvedValueOnce(REVISION(3));
		const container = render();
		await flush();

		await act(async () => buttonNamed(container, "New policy pack")?.click());
		await type(fieldLabelled("Name"), "Review rules");
		await type(fieldLabelled("Definition (JSON)"), "[]");
		expect(document.body.textContent).toContain("Must be a JSON object");
		expect(buttonNamed(document.body, "Create")?.disabled).toBe(true);
		await type(fieldLabelled("Definition (JSON)"), '{ "rules": [] }');
		await act(async () => buttonNamed(document.body, "Create")?.click());
		await flush();
		expect(controlPlaneApi.createPolicyPack).toHaveBeenLastCalledWith({
			name: "Review rules",
			slug: "review-rules",
			description: undefined,
			definition: { rules: [] },
		});
		expect(document.body.textContent).toContain(
			"Model route policy is invalid",
		);
		expect(document.body.textContent).toContain("bad_route: Unknown model");
		await act(async () => buttonNamed(document.body, "Create")?.click());
		await flush();
		expect(controlPlaneApi.createPolicyPack).toHaveBeenCalledTimes(2);
		expect(document.body.textContent).not.toContain(
			"The policy pack was not created",
		);

		await act(async () => buttonNamed(container, "Publish version")?.click());
		expect(document.body.textContent).toContain("Publish version 3");
		await type(fieldLabelled("Definition (JSON)"), '{ "rules": ["a"] }');
		await act(async () =>
			document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click(),
		);
		await act(async () => buttonNamed(document.body, "Publish")?.click());
		await flush();
		expect(document.body.textContent).toContain("CTO Tedi uses it");
		await act(async () =>
			buttonNamed(document.body, "Publish anyway")?.click(),
		);
		await flush();
		expect(controlPlaneApi.publishPolicyPackRevision).toHaveBeenLastCalledWith({
			id: v2.id,
			expectedVersion: 2,
			changeSummary: undefined,
			name: "Default policy",
			description: null,
			definition: { rules: ["a"] },
			status: "archived",
			acknowledgeDependents: ["tedi:cto"],
		});
	});
});
