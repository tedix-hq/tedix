import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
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
	hasPublishedWorkspaceAppTemplateRevision: async () => false,
	findWorkspaceOutputEditor: async () => undefined,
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
	listOsWorkspaceOutputResourcesForApp: reads.resources,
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
	readOutputRevisionRow: reads.revision,
}));
vi.mock("./workspace-resource-storage", async (original) => ({
	...(await original<typeof import("./workspace-resource-storage")>()),
	findWorkspaceOutputResource: reads.resource,
	installWorkspaceApp: reads.install,
	linkWorkspaceOutputEditor: reads.link,
}));

import { attachOutputEditor, installOutputEditor } from "./os-output-editor";
import { upgradeStaleOutputEditor } from "./os-output-editor-upgrade";

const workspace = { id: "workspace-1", organizationId: "org-1" };
const context = {
	db: {},
	organizationId: workspace.organizationId,
} as BaseContext;
const output = {
	id: "output-1",
	organizationId: workspace.organizationId,
	workspaceId: workspace.id,
	kind: "document" as const,
	status: "active",
	currentRevisionId: "output-revision-1",
	title: "Plan",
};
const input = {
	workspaceId: workspace.id,
	outputId: output.id,
	kind: output.kind,
};
const outputRevision: { id: string; accessEnvelope: string | null } = {
	id: output.currentRevisionId,
	accessEnvelope: "{}",
};
const slot = "doc_output1";
const gadget = {
	id: "gadget-1",
	organizationId: workspace.organizationId,
	workspaceId: workspace.id,
	status: "active",
	currentRevisionId: "gadget-revision-1",
	sourceBlueprintRevisionId: "blueprint-revision-old",
} as Parameters<typeof upgradeStaleOutputEditor>[1];
const manifest = buildDocBlueprint(slot).gadgets[0]!.manifest;
const staleRevision = {
	id: gadget.currentRevisionId,
	organizationId: workspace.organizationId,
	gadgetId: gadget.id,
	revision: 1,
	manifest: JSON.stringify({
		...manifest,
		config: {
			...manifest.config,
			settings: {
				...manifest.config?.settings,
				blueprintVersion: DOC_BLUEPRINT_VERSION - 1,
			},
		},
	}),
} as Parameters<typeof upgradeStaleOutputEditor>[2];

beforeEach(() => {
	vi.resetAllMocks();
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("editor for an output this request created", () => {
	const known = {
		workspace,
		output,
		revision: outputRevision,
		resource: undefined,
	};
	const install = (rows: typeof known) =>
		installOutputEditor(
			input,
			context,
			rows as Parameters<typeof installOutputEditor>[2],
		);

	afterEach(() => {
		expect(reads.install).not.toHaveBeenCalled();
	});

	it("reuses the created rows without re-reading them and refuses missing source access", async () => {
		await expect(
			install({
				...known,
				revision: { ...outputRevision, accessEnvelope: null },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		for (const read of [
			reads.workspace,
			reads.output,
			reads.revision,
			reads.resource,
		]) {
			expect(read).not.toHaveBeenCalled();
		}
	});

	it("refuses created rows for a different workspace, output, or revision", async () => {
		for (const rows of [
			{ ...known, workspace: { ...workspace, id: "workspace-2" } },
			{ ...known, output: { ...output, id: "output-2" } },
			{ ...known, revision: { ...outputRevision, id: "output-revision-0" } },
		]) {
			await expect(install(rows)).rejects.toMatchObject({ code: "NOT_FOUND" });
		}
	});
});

describe("Output editor failure logs", () => {
	const failure = new Error("private SQL parameters", {
		cause: new TypeError("private provider payload"),
	});

	it.each([
		{
			operation: "attach",
			read: reads.resource,
			run: () => attachOutputEditor(context, output),
			result: { status: "failed", reason: "install_failed" },
		},
		{
			operation: "upgrade",
			read: reads.resources,
			run: () => upgradeStaleOutputEditor(context, gadget, staleRevision),
			result: undefined,
		},
	])(
		"omits thrown text when $operation fails",
		async ({ operation, read, run, result }) => {
			read.mockRejectedValueOnce(failure);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

			await expect(run()).resolves.toEqual(result);
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining(`output_editor_${operation}_failed`),
			);
			expect(JSON.stringify(warn.mock.calls)).not.toMatch(
				/private SQL parameters|private provider payload/,
			);
		},
	);
});

it("serves the winning revision to both concurrent readers", async () => {
	const resource = {
		id: "resource-1",
		status: "active",
		providerId: "tedix",
		resourceType: "output",
		providerResourceId: output.id,
		slot,
		metadata: "{}",
	};
	let current = staleRevision;
	reads.resources.mockResolvedValue([resource]);
	reads.workspace.mockResolvedValue(workspace);
	reads.output.mockResolvedValue(output);
	reads.revision.mockResolvedValue(outputRevision);
	reads.resource.mockResolvedValue(resource);
	reads.link.mockResolvedValue(resource);
	reads.gadget.mockImplementation(async () => ({
		...gadget,
		currentRevisionId: current.id,
	}));
	reads.gadgetRevision.mockImplementation(
		async (_db: unknown, scope: { revisionId: string }) =>
			[staleRevision, current].find(({ id }) => id === scope.revisionId),
	);
	const competingWrite = Promise.withResolvers<void>();
	reads.createGadgetRevision
		.mockImplementationOnce(
			async (_db: unknown, next: { id: string; manifest: string }) => {
				// Let the other read reach the stale revision before the winner commits.
				await competingWrite.promise;
				current = {
					...staleRevision,
					id: next.id,
					revision: 2,
					manifest: next.manifest,
				};
				return { ok: true };
			},
		)
		.mockImplementationOnce(async () => {
			competingWrite.resolve();
			return { ok: false };
		});

	const served = await Promise.all([
		upgradeStaleOutputEditor(context, gadget, staleRevision),
		upgradeStaleOutputEditor(context, gadget, staleRevision),
	]);

	expect(current.id).not.toBe(staleRevision.id);
	expect(served.map((result) => result?.revision.id)).toEqual([
		current.id,
		current.id,
	]);
});
