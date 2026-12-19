import { describe, expect, it, vi } from "vite-plus/test";
import { buildDocBlueprint } from "@tedix/api-contract/assets/doc-blueprint";
import { DOC_BLUEPRINT_VERSION } from "@tedix/api-contract/assets/office-editor-versions";
import type { BaseContext } from "../rpc/orpc";

const reads = vi.hoisted(() => ({
	workspace: vi.fn(),
	output: vi.fn(),
	revision: vi.fn(),
	resource: vi.fn(),
	resources: vi.fn(),
	install: vi.fn(),
	gadget: vi.fn(),
	gadgetRevision: vi.fn(),
	createGadgetRevision: vi.fn(),
	link: vi.fn(),
}));

vi.mock("@tedix/db/queries/os-workspaces/gadgets", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/os-workspaces/gadgets")
	>()),
	getOsGadget: reads.gadget,
}));
vi.mock(
	"@tedix/db/queries/os-workspaces/gadget-revisions",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/os-workspaces/gadget-revisions")
		>()),
		getOsGadgetRevision: reads.gadgetRevision,
		createOsGadgetRevision: reads.createGadgetRevision,
	}),
);
vi.mock("@tedix/db/queries/os-workspaces/install-app", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/os-workspaces/install-app")
	>()),
	publishWorkspaceAppTemplate: async () => {},
}));
vi.mock("@tedix/db/queries/os-workspaces/blueprints", () => ({
	findOsBlueprintIdByName: async () => null,
}));
vi.mock("./os-derived-resource-access", () => ({
	parseDerivedAccessEnvelope: (value: string | null) => value && {},
	authorizeDerivedOutputSources: async () => true,
}));

vi.mock("@tedix/db/queries/os-workspaces/resources", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/os-workspaces/resources")
	>()),
	listOsWorkspaceResources: reads.resources,
}));
vi.mock("../rpc/routers/workspace-request-context", async (original) => ({
	...(await original<
		typeof import("../rpc/routers/workspace-request-context")
	>()),
	queryDb: () => ({}),
	resolveCreator: () => ({ kind: "user", id: "user-1" }),
}));
vi.mock("../rpc/routers/workspace-guards", async (original) => ({
	...(await original<typeof import("../rpc/routers/workspace-guards")>()),
	requireWorkspace: reads.workspace,
	requireOutput: reads.output,
}));
vi.mock("./workspace-output-storage-reads", () => ({
	getOsOutputRevision: reads.revision,
}));
vi.mock("./workspace-resource-storage", async (original) => ({
	...(await original<typeof import("./workspace-resource-storage")>()),
	findWorkspaceOutputResource: reads.resource,
	installWorkspaceApp: reads.install,
	linkWorkspaceOutputEditor: reads.link,
}));

import { attachOutputEditor, installOutputEditor } from "./os-output-editor";
import { upgradeStaleOutputEditor } from "./os-output-editor-upgrade";

describe("editor for an output this request created", () => {
	const workspace = { id: "workspace-1", organizationId: "org-1" };
	const output = {
		id: "output-1",
		workspaceId: "workspace-1",
		kind: "document",
		status: "active",
		currentRevisionId: "revision-1",
	};
	const context = { db: {}, organizationId: "org-1" } as BaseContext;
	const input = {
		workspaceId: "workspace-1",
		outputId: "output-1",
		kind: "document",
	} as const;

	it("reuses the created rows without re-reading them, then still checks source access", async () => {
		reads.workspace.mockClear();
		reads.output.mockClear();
		reads.revision.mockClear();
		reads.resource.mockClear();
		reads.install.mockClear();
		const refused = await installOutputEditor(input, context, {
			workspace,
			output,
			revision: { id: "revision-1", accessEnvelope: null },
			resource: undefined,
		} as unknown as Parameters<typeof installOutputEditor>[2]).catch(
			(error: unknown) => error,
		);
		expect(refused).toMatchObject({
			message: "Output source access is unavailable",
		});
		expect(reads.workspace).not.toHaveBeenCalled();
		expect(reads.output).not.toHaveBeenCalled();
		expect(reads.revision).not.toHaveBeenCalled();
		expect(reads.resource).not.toHaveBeenCalled();
		expect(reads.install).not.toHaveBeenCalled();
	});

	it("refuses rows that do not describe the requested current output", async () => {
		const known = (override: object) =>
			({
				workspace,
				output,
				revision: { id: "revision-1", accessEnvelope: null },
				resource: undefined,
				...override,
			}) as unknown as Parameters<typeof installOutputEditor>[2];
		for (const rows of [
			known({ revision: { id: "revision-0", accessEnvelope: null } }),
			known({ workspace: { id: "workspace-2", organizationId: "org-1" } }),
			known({ output: { ...output, id: "output-2" } }),
		])
			expect(
				await installOutputEditor(input, context, rows).catch(
					(error: unknown) => error,
				),
			).toMatchObject({ message: "Active workspace output not found" });
		expect(reads.install).not.toHaveBeenCalled();
	});
});

describe("Output editor failure logs", () => {
	const context = { db: {}, organizationId: "org-1" } as BaseContext;
	const failure = new Error("private SQL parameters", {
		cause: new TypeError("private provider payload"),
	});
	const exception = { type: "Error", cause: { type: "TypeError" } };

	it("omits thrown text from the attach log and result", async () => {
		reads.resource.mockRejectedValueOnce(failure);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(
				attachOutputEditor(context, {
					id: "output-1",
					organizationId: "org-1",
					workspaceId: "workspace-1",
					kind: "document",
				}),
			).resolves.toEqual({ status: "failed", reason: "install_failed" });
			expect(warn).toHaveBeenCalledWith(
				JSON.stringify({
					event: "output_editor_attach_failed",
					organizationId: "org-1",
					outputId: "output-1",
					exception,
				}),
			);
		} finally {
			warn.mockRestore();
		}
	});

	it("omits thrown text from the upgrade log and keeps the current revision", async () => {
		reads.resources.mockRejectedValueOnce(failure);
		const gadget = {
			id: "gadget-1",
			organizationId: "org-1",
			workspaceId: "workspace-1",
			status: "active",
		} as Parameters<typeof upgradeStaleOutputEditor>[1];
		const revision = {
			manifest: JSON.stringify({
				entry: "doc",
				config: {
					settings: { editor: "document-v2", slot: "doc", blueprintVersion: 1 },
				},
			}),
		} as Parameters<typeof upgradeStaleOutputEditor>[2];
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(
				upgradeStaleOutputEditor(context, gadget, revision),
			).resolves.toBeUndefined();
			expect(warn).toHaveBeenCalledWith(
				JSON.stringify({
					event: "output_editor_upgrade_failed",
					organizationId: "org-1",
					gadgetId: "gadget-1",
					exception,
				}),
			);
		} finally {
			warn.mockRestore();
		}
	});
});

describe("concurrent reads of one stale editor", () => {
	it("serve the upgraded revision to the read that loses the revision CAS", async () => {
		const slot = "doc_output1";
		const stale = buildDocBlueprint(slot).gadgets[0]!.manifest;
		stale.config = {
			...stale.config,
			settings: {
				...(stale.config?.settings as object),
				blueprintVersion: DOC_BLUEPRINT_VERSION - 1,
			},
		};
		const staleRevision = {
			id: "gadget-revision-1",
			organizationId: "org-1",
			gadgetId: "gadget-1",
			revision: 1,
			manifest: JSON.stringify(stale),
		} as Parameters<typeof upgradeStaleOutputEditor>[2];
		const revisions = new Map([[staleRevision.id, staleRevision]]);
		let current = staleRevision.id;
		const gadget = () =>
			({
				id: "gadget-1",
				organizationId: "org-1",
				workspaceId: "workspace-1",
				status: "active",
				currentRevisionId: current,
				sourceBlueprintRevisionId: "blueprint-revision-old",
			}) as Parameters<typeof upgradeStaleOutputEditor>[1];
		reads.resources.mockResolvedValue([
			{
				providerId: "tedix",
				resourceType: "output",
				providerResourceId: "output-1",
				slot,
				metadata: "{}",
			},
		]);
		reads.workspace.mockResolvedValue({
			id: "workspace-1",
			organizationId: "org-1",
		});
		reads.output.mockResolvedValue({
			id: "output-1",
			workspaceId: "workspace-1",
			kind: "document",
			status: "active",
			currentRevisionId: "output-revision-1",
			title: "Plan",
		});
		reads.revision.mockResolvedValue({
			id: "output-revision-1",
			accessEnvelope: "{}",
		});
		reads.resource.mockResolvedValue({
			id: "resource-1",
			status: "active",
			slot,
		});
		reads.gadget.mockImplementation(async () => gadget());
		reads.gadgetRevision.mockImplementation(
			async (_db: unknown, scope: { revisionId: string }) =>
				revisions.get(scope.revisionId),
		);
		// Both reads pass the stale check before either commits.
		reads.createGadgetRevision.mockImplementation(
			async (
				_db: unknown,
				next: { id: string; expectedRevision: number; manifest: string },
			) => {
				await new Promise((resolve) => setTimeout(resolve, 0));
				const previous = revisions.get(current)!;
				if (previous.revision !== next.expectedRevision) return { ok: false };
				revisions.set(next.id, {
					...previous,
					id: next.id,
					revision: previous.revision + 1,
					manifest: next.manifest,
				});
				current = next.id;
				return { ok: true };
			},
		);
		reads.link.mockResolvedValue({ id: "resource-1" });
		const context = { db: {}, organizationId: "org-1" } as BaseContext;
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		try {
			const served = await Promise.all([
				upgradeStaleOutputEditor(context, gadget(), staleRevision),
				upgradeStaleOutputEditor(context, gadget(), staleRevision),
			]);
			expect(reads.createGadgetRevision).toHaveBeenCalledTimes(2);
			expect(current).not.toBe(staleRevision.id);
			for (const result of served) expect(result?.revision.id).toBe(current);
			expect(warn).not.toHaveBeenCalled();
			expect(info).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
			info.mockRestore();
		}
	});
});
