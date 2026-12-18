import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";

const reads = vi.hoisted(() => ({
	workspace: vi.fn(),
	output: vi.fn(),
	revision: vi.fn(),
	resource: vi.fn(),
	resources: vi.fn(),
	install: vi.fn(),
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
}));
vi.mock("../rpc/routers/workspace-guards", async (original) => ({
	...(await original<typeof import("../rpc/routers/workspace-guards")>()),
	requireWorkspace: reads.workspace,
	requireOutput: reads.output,
}));
vi.mock("./workspace-output-storage", () => ({
	getOsOutputRevision: reads.revision,
}));
vi.mock("./workspace-resource-storage", async (original) => ({
	...(await original<typeof import("./workspace-resource-storage")>()),
	findWorkspaceOutputResource: reads.resource,
	installWorkspaceApp: reads.install,
}));

import {
	attachOutputEditor,
	installOutputEditor,
	upgradeStaleOutputEditor,
} from "./os-output-editor";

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
