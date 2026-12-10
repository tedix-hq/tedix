import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkspaceTemplateSet } from "@tedix/api-contract/schemas/control-plane";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const controlPlane = vi.hoisted(() => ({
	listWorkspaceTemplateSets: vi.fn(),
	listWorkspaceTemplateSetRevisions: vi.fn(),
	diffWorkspaceTemplateSetRevisions: vi.fn(),
	rollbackWorkspaceTemplateSetRevision: vi.fn(),
	createWorkspaceTemplateSet: vi.fn(),
	publishWorkspaceTemplateSetRevision: vi.fn(),
	deleteWorkspaceTemplateSet: vi.fn(),
}));
const tedis = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { controlPlane, tedis } }));

import { WorkspaceTemplateSettingsApp } from "./workspace-template-settings-app";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function revision(version: number): WorkspaceTemplateSet {
	return {
		id: `template-${version}`,
		organizationId: "org",
		name: "Project defaults",
		slug: "project-defaults",
		description: null,
		scope: "organization",
		status: "active",
		version,
		supersedesRevisionId: version > 1 ? `template-${version - 1}` : null,
		rollbackOfRevisionId: null,
		changeSummary: null,
		publishedAt: null,
		publishedBy: null,
		templates: {},
		createdAt: null,
		updatedAt: null,
	};
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick++) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

function typeInto(
	element: HTMLInputElement | HTMLTextAreaElement,
	value: string,
) {
	const prototype = Object.getPrototypeOf(element);
	Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(
		element,
		value,
	);
	element.dispatchEvent(new Event("input", { bubbles: true }));
}

function field(root: ParentNode, label: string) {
	const labelNode = Array.from(root.querySelectorAll("label")).find(
		(node) => node.textContent === label,
	);
	const control = labelNode?.htmlFor
		? document.getElementById(labelNode.htmlFor)
		: null;
	if (!control) throw new Error(`Field "${label}" is missing`);
	return control as HTMLInputElement | HTMLTextAreaElement;
}

function render() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceTemplateSettingsApp organizationId="org" />
			</QueryClientProvider>,
		),
	);
	return {
		container,
		cleanup() {
			act(() => root.unmount());
			client.clear();
			container.remove();
		},
	};
}

function button(root: ParentNode, label: string) {
	const match = Array.from(root.querySelectorAll("button")).find(
		(node) => (node.getAttribute("aria-label") ?? node.textContent) === label,
	);
	if (!match) throw new Error(`Button "${label}" is missing`);
	return match;
}

it("compares a shared set revision with its latest version and shows a refused comparison", async () => {
	vi.clearAllMocks();
	const older = { ...revision(1), scope: "system", organizationId: null };
	const latest = { ...revision(3), scope: "system", organizationId: null };
	const other = { ...latest, id: "other-3", slug: "other", name: "Other set" };
	const refusal = "Revisions do not belong to the same workspace template set";
	controlPlane.listWorkspaceTemplateSets.mockResolvedValue({
		data: [latest, other],
	});
	controlPlane.listWorkspaceTemplateSetRevisions
		.mockResolvedValueOnce({ data: [latest, older] })
		.mockResolvedValueOnce({ data: [other, older] });
	controlPlane.diffWorkspaceTemplateSetRevisions
		.mockResolvedValueOnce({
			fromRevisionId: older.id,
			toRevisionId: latest.id,
			changes: [
				{
					path: "$.project.name",
					kind: "changed",
					before: "Old",
					after: "New",
				},
				{ path: "$.project.apps", kind: "added", after: ["notes"] },
				{ path: "$.project.description", kind: "removed", before: "Retired" },
			],
		})
		.mockRejectedValueOnce({ code: "BAD_REQUEST", message: refusal });

	const { container, cleanup } = render();
	try {
		await flush();
		const [firstSet, secondSet] = container.querySelectorAll(
			'[aria-label="Workspace template sets"] > li',
		);
		if (!firstSet || !secondSet) throw new Error("Expected two template sets");
		await act(async () => button(firstSet, "Revisions").click());
		await flush();
		expect(
			controlPlane.diffWorkspaceTemplateSetRevisions,
		).not.toHaveBeenCalled();
		const compare = "Compare version 1 with the latest";
		await act(async () => button(firstSet, compare).click());
		await flush();
		expect(
			controlPlane.diffWorkspaceTemplateSetRevisions,
		).toHaveBeenLastCalledWith(
			{ id: older.id, otherId: latest.id },
			expect.anything(),
		);
		const panel = firstSet.querySelector(
			'[aria-label="Changes from version 1 to version 3"]',
		);
		const paths = Array.from(
			panel?.querySelectorAll('[aria-label="Template changes"] li') ?? [],
			(row) => row.textContent,
		);
		expect(paths).toEqual([
			expect.stringContaining('project.name"Old" → "New"'),
			expect.stringContaining('project.appsNow ["notes"]'),
			expect.stringContaining('project.descriptionWas "Retired"'),
		]);

		await act(async () => button(secondSet, "Revisions").click());
		await flush();
		expect(
			container.querySelector('[aria-label="Template changes"]'),
		).toBeNull();
		await act(async () => button(secondSet, compare).click());
		await flush();
		expect(
			controlPlane.diffWorkspaceTemplateSetRevisions,
		).toHaveBeenLastCalledWith(
			{ id: older.id, otherId: other.id },
			expect.anything(),
		);
		expect(
			secondSet.querySelector('[data-slot="load-error-help"]')?.textContent,
		).toBe(refusal);
		expect(
			secondSet.querySelector('[aria-label="Template changes"]'),
		).toBeNull();
	} finally {
		cleanup();
	}
});

it("lists template sets and restores an older revision only after confirmation", async () => {
	const [v1, v2, v3, v4] = [revision(1), revision(2), revision(3), revision(4)];
	const tedi = {
		id: "tedi-1",
		displayName: "Project tedi",
		workspaceTemplateSetId: v3.id,
	};
	const olderPin = {
		id: "tedi-2",
		displayName: "Research tedi",
		workspaceTemplateSetId: v2.id,
	};
	controlPlane.listWorkspaceTemplateSets
		.mockResolvedValueOnce({ data: [v3] })
		.mockResolvedValue({ data: [v4] });
	controlPlane.listWorkspaceTemplateSetRevisions
		.mockResolvedValueOnce({ data: [v3, v2, v1] })
		.mockResolvedValue({ data: [v4, v3, v2, v1] });
	controlPlane.rollbackWorkspaceTemplateSetRevision.mockResolvedValue(v4);
	tedis.list
		.mockResolvedValueOnce({ data: [olderPin, tedi] })
		.mockResolvedValue({
			data: [olderPin, { ...tedi, workspaceTemplateSetId: v4.id }],
		});

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	try {
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceTemplateSettingsApp organizationId="org" />
				</QueryClientProvider>,
			),
		);
		await flush();
		expect(container.textContent).toContain("Project defaults");
		await act(async () => button(container, "Revisions").click());
		await flush();
		expect(controlPlane.listWorkspaceTemplateSetRevisions).toHaveBeenCalledWith(
			{ id: v3.id },
			expect.anything(),
		);
		const history = container.querySelector('[aria-label="Revisions"]');
		expect(history?.textContent).toContain("Version 1");
		expect(history?.textContent).toContain("Version 2");
		expect(history?.textContent).toContain("Version 3");

		await act(async () => button(container, "Restore version 1").click());
		const dialog = () => document.querySelector('[role="alertdialog"]')!;
		expect(dialog().textContent).toContain("moves Project tedi from version 3");
		await act(async () => button(dialog(), "Cancel").click());
		expect(
			controlPlane.rollbackWorkspaceTemplateSetRevision,
		).not.toHaveBeenCalled();

		await act(async () => button(container, "Restore version 1").click());
		expect(
			controlPlane.rollbackWorkspaceTemplateSetRevision,
		).not.toHaveBeenCalled();
		await act(async () => button(dialog(), "Restore").click());
		await flush();
		expect(
			controlPlane.rollbackWorkspaceTemplateSetRevision,
		).toHaveBeenCalledExactlyOnceWith(
			{
				id: v3.id,
				targetRevisionId: v1.id,
				tediId: tedi.id,
				expectedVersion: 3,
			},
			expect.anything(),
		);
		expect(history?.textContent).toContain("Version 4");
		expect(button(container, "Restore version 3")).toBeTruthy();
		expect(container.querySelector('[role="status"]')?.textContent).toContain(
			"Restored as version 4.",
		);
	} finally {
		act(() => root.unmount());
		client.clear();
		container.remove();
	}
});

it("creates a set and refuses templates that are not a JSON object", async () => {
	vi.clearAllMocks();
	const created = { ...revision(1), name: "Support", slug: "support" };
	controlPlane.listWorkspaceTemplateSets
		.mockResolvedValueOnce({ data: [] })
		.mockResolvedValue({ data: [created] });
	controlPlane.createWorkspaceTemplateSet.mockResolvedValue(created);
	const { container, cleanup } = render();
	try {
		await flush();
		await act(async () => button(container, "New set").click());
		await act(async () => typeInto(field(container, "Name"), "Support"));
		expect(field(container, "Slug").value).toBe("support");
		await act(async () => typeInto(field(container, "Templates JSON"), "[]"));
		await act(async () => button(container, "Create set").click());
		expect(container.textContent).toContain("Templates must be a JSON object");
		await act(async () =>
			typeInto(field(container, "Templates JSON"), '{"files": {'),
		);
		expect(container.textContent).toContain("Templates are not valid JSON");
		expect(controlPlane.createWorkspaceTemplateSet).not.toHaveBeenCalled();

		await act(async () =>
			typeInto(
				field(container, "Templates JSON"),
				'{"files": {"soul": "# Support"}}',
			),
		);
		await act(async () => button(container, "Create set").click());
		await flush();
		expect(
			controlPlane.createWorkspaceTemplateSet,
		).toHaveBeenCalledExactlyOnceWith(
			{
				name: "Support",
				slug: "support",
				scope: "organization",
				templates: { files: { soul: "# Support" } },
			},
			expect.anything(),
		);
		expect(container.querySelector("form")).toBeNull();
		expect(container.textContent).toContain("Support");
	} finally {
		cleanup();
	}
});

it("publishes a revision with a summary and shows a version conflict", async () => {
	vi.clearAllMocks();
	const [v1, v2] = [revision(1), revision(2)];
	controlPlane.listWorkspaceTemplateSets
		.mockResolvedValueOnce({ data: [v1] })
		.mockResolvedValue({ data: [v2] });
	controlPlane.publishWorkspaceTemplateSetRevision.mockRejectedValue(
		Object.assign(new Error("The definition head changed"), {
			code: "CONFLICT",
		}),
	);
	const { container, cleanup } = render();
	try {
		await flush();
		await act(async () =>
			button(container, "Publish revision of Project defaults").click(),
		);
		await act(async () =>
			typeInto(field(container, "Templates JSON"), '{"files": {}}'),
		);
		await act(async () => button(container, "Publish version 2").click());
		expect(container.textContent).toContain("Describe what changed.");
		expect(
			controlPlane.publishWorkspaceTemplateSetRevision,
		).not.toHaveBeenCalled();

		await act(async () =>
			typeInto(field(container, "Change summary"), "Clear the soul file"),
		);
		await act(async () => button(container, "Publish version 2").click());
		await flush();
		expect(
			controlPlane.publishWorkspaceTemplateSetRevision,
		).toHaveBeenCalledExactlyOnceWith(
			{
				id: v1.id,
				expectedVersion: 1,
				changeSummary: "Clear the soul file",
				templates: { files: {} },
			},
			expect.anything(),
		);
		expect(container.textContent).toContain(
			"Someone published a newer version",
		);
		expect(container.textContent).toContain("version 2 is now the latest");
		expect(controlPlane.listWorkspaceTemplateSets).toHaveBeenCalledTimes(2);
		expect(button(container, "Publish version 2").disabled).toBe(true);
	} finally {
		cleanup();
	}
});

it("offers no publish editor for system sets", async () => {
	vi.clearAllMocks();
	controlPlane.listWorkspaceTemplateSets.mockResolvedValue({
		data: [{ ...revision(1), scope: "system", organizationId: null }],
	});
	const { container, cleanup } = render();
	try {
		await flush();
		expect(container.textContent).toContain("Project defaults");
		expect(container.textContent).not.toContain("Publish revision");
	} finally {
		cleanup();
	}
});

it("archives a pinned set only after the admin confirms its dependents, and offers nothing for system sets", async () => {
	vi.clearAllMocks();
	const own = revision(1);
	const system = {
		...revision(1),
		id: "system-1",
		scope: "system" as const,
		organizationId: null,
	};
	controlPlane.listWorkspaceTemplateSets.mockResolvedValue({
		data: [own, system],
	});
	controlPlane.deleteWorkspaceTemplateSet
		.mockRejectedValueOnce(
			Object.assign(new Error("in use"), {
				data: {
					code: "ROW_IN_USE",
					dependents: [{ key: "tedi:cto", label: "CTO Tedi uses it" }],
				},
			}),
		)
		.mockResolvedValueOnce({ success: true });
	const { container, cleanup } = render();
	try {
		await flush();
		const archives = Array.from(container.querySelectorAll("button")).filter(
			(node) => node.textContent === "Archive",
		);
		expect(archives).toHaveLength(1);
		await act(async () => archives[0]?.click());
		await act(async () =>
			Array.from(document.body.querySelectorAll("button"))
				.filter((node) => node.textContent === "Archive")
				.at(-1)
				?.click(),
		);
		await flush();
		expect(controlPlane.deleteWorkspaceTemplateSet).toHaveBeenLastCalledWith({
			id: own.id,
			acknowledgeDependents: undefined,
		});
		expect(document.body.textContent).toContain("CTO Tedi uses it");
		await act(async () => button(document.body, "Archive anyway").click());
		await flush();
		expect(controlPlane.deleteWorkspaceTemplateSet).toHaveBeenLastCalledWith({
			id: own.id,
			acknowledgeDependents: ["tedi:cto"],
		});
	} finally {
		cleanup();
	}
});
