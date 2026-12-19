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
		publishedAt: "2026-01-01T00:00:00.000Z",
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

function fieldError(input: HTMLElement) {
	const errorId = input.getAttribute("aria-describedby");
	return errorId ? document.getElementById(errorId)?.textContent : null;
}

it("links each empty create field to its validation message after submit", async () => {
	controlPlane.listWorkspaceTemplateSets.mockResolvedValue({ data: [] });
	const { container, cleanup } = render();
	try {
		await flush();
		act(() => button(container, "New set").click());
		const name = field(container, "Name");
		const slug = field(container, "Slug");
		expect(fieldError(name)).toBeNull();
		expect(fieldError(slug)).toBeNull();

		act(() => button(container, "Create set").click());
		expect(fieldError(name)).toBe("Enter a name.");
		expect(fieldError(slug)).toBe("Enter a slug.");

		act(() => typeInto(name, "Example"));
		expect(name.hasAttribute("aria-describedby")).toBe(false);
		expect(slug.hasAttribute("aria-describedby")).toBe(false);
	} finally {
		cleanup();
	}
});

it("checks and submits the normalized custom slug", async () => {
	const existing = revision(1);
	controlPlane.listWorkspaceTemplateSets.mockResolvedValue({
		data: [existing],
	});
	const create = controlPlane.createWorkspaceTemplateSet;
	create.mockClear();
	create.mockResolvedValue({ ...existing, slug: "my-set" });
	const { container, cleanup } = render();
	try {
		await flush();
		act(() => button(container, "New set").click());
		act(() => typeInto(field(container, "Name"), "New template"));
		const slug = field(container, "Slug");
		act(() => typeInto(slug, "PROJECT-DEFAULTS"));
		expect(fieldError(slug)).toBe(
			"A set with the slug “project-defaults” already exists.",
		);
		act(() => button(container, "Create set").click());
		expect(create).not.toHaveBeenCalled();

		act(() => typeInto(slug, "My "));
		expect(slug.value).toBe("My ");
		act(() => typeInto(slug, `${slug.value}Set`));
		expect(fieldError(slug)).toBeNull();
		await act(async () => button(container, "Create set").click());
		await flush();
		expect(create).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ slug: "my-set" }),
			expect.anything(),
		);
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
		expect(fieldError(field(container, "Change summary"))).toBe(
			"Describe what changed.",
		);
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

it("resends a failed restore from the confirmation dialog", async () => {
	vi.clearAllMocks();
	const [v1, v2, v3] = [revision(1), revision(2), revision(3)];
	controlPlane.listWorkspaceTemplateSets.mockResolvedValue({ data: [v2] });
	controlPlane.listWorkspaceTemplateSetRevisions.mockResolvedValue({
		data: [v2, v1],
	});
	tedis.list.mockResolvedValue({
		data: [{ id: "tedi", name: "Project tedi", workspaceTemplateSetId: v2.id }],
	});
	const restore = controlPlane.rollbackWorkspaceTemplateSetRevision;
	restore
		.mockRejectedValueOnce(new Error("Restore unavailable"))
		.mockResolvedValueOnce(v3);
	const { container, cleanup } = render();
	try {
		await flush();
		await act(async () => button(container, "Revisions").click());
		await flush();
		await act(async () => button(container, "Restore version 1").click());
		await act(async () => button(document.body, "Restore").click());
		await flush();
		expect(restore).toHaveBeenCalledTimes(1);
		const retry = button(document.body, "Try again");
		expect(retry.disabled).toBe(false);
		await act(async () => retry.click());
		await flush();
		expect(restore).toHaveBeenCalledTimes(2);
		expect(restore).toHaveBeenNthCalledWith(
			2,
			{
				id: v2.id,
				targetRevisionId: v1.id,
				tediId: "tedi",
				expectedVersion: 2,
			},
			expect.anything(),
		);
		expect(container.textContent).toContain("Restored as version 3.");
	} finally {
		cleanup();
	}
});
