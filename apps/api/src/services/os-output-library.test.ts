import { describe, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	outputQuery: vi.fn(() => {
		throw new Error("Library must not query workspace objects");
	}),
}));
vi.mock("cloudflare:workers", () => ({
	env: { WORKSPACE_RUNTIME: { outputQuery: mocks.outputQuery } },
}));
vi.mock("@tedix/db/queries/workspace-feed/read", () => ({
	listWorkspaceOutputLibrary: mocks.list,
}));
import { buildOsOutputLibrary } from "./os-output-library";

function indexRow(patch: Record<string, unknown> = {}) {
	return {
		index: {
			id: "out-1:1",
			organizationId: "org-1",
			workspaceId: "org:org-1",
			outputId: "out-1",
			revision: 1,
			revisionId: "rev-1",
			isCurrent: 1,
			outputKind: "document",
			title: "Protected",
			status: "active",
			searchText: "",
			note: null,
			outputCreatedByKind: "user",
			outputCreatedById: "u-1",
			outputCreatedAt: "2026-11-04",
			revisionCreatedByKind: "user",
			revisionCreatedById: "u-1",
			revisionCreatedAt: "2026-11-04",
			skillRunId: null,
			skillId: null,
			accessEnvelope: null,
			contentSha256: null,
			contentBytes: null,
			bodyR2Key: null,
			updatedAt: "2026-11-04",
			...patch,
		},
		workspace: null,
	};
}

describe("buildOsOutputLibrary", () => {
	it("returns openable metadata cards from the projection, never a body", async () => {
		mocks.list.mockResolvedValue([{ ...indexRow(), shared: true }]);
		const result = await buildOsOutputLibrary({} as never, {
			organizationId: "org-1",
			viewer: { userIds: [] },
			creator: { kind: "user", id: "u-1" },
			limit: 20,
			canReadRevision: async () => true,
			readRevision: mocks.outputQuery,
		});
		expect(result.items[0]).toMatchObject({
			output: { id: "out-1", workspaceId: null, currentRevisionId: "rev-1" },
			preview: { kind: "metadata" },
			scope: "mine",
			shared: true,
			currentRevision: { id: "rev-1", revision: 1 },
		});
		expect(mocks.list).toHaveBeenCalledWith(
			{},
			{ organizationId: "org-1", viewer: { userIds: [] } },
			expect.objectContaining({ limit: 21 }),
		);
	});

	it("preserves inventory when source access is unavailable", async () => {
		mocks.list.mockResolvedValue([
			indexRow({ outputCreatedByKind: "service", outputCreatedById: "s-1" }),
		]);
		const result = await buildOsOutputLibrary({} as never, {
			organizationId: "org-1",
			viewer: { userIds: [] },
			creator: { kind: "user", id: "user-1" },
			limit: 20,
			canReadRevision: async () => false,
			readRevision: mocks.outputQuery,
		});
		expect(result).toMatchObject({
			items: [
				{
					scope: "organization",
					preview: { kind: "unavailable", reason: "source_access_unavailable" },
				},
			],
			truncated: false,
		});
	});

	it("excludes current title, former title, and body matches without source access", async () => {
		const match = { index: 75, snippet: "Context for the lighthouse passage." };
		mocks.list.mockResolvedValue([
			{ ...indexRow(), match },
			{ ...indexRow({ title: "Lighthouse", outputId: "out-2" }), match },
			{
				...indexRow({ outputKind: "sheet", outputId: "out-3" }),
				formerTitle: "Lighthouse log",
				needsCellIndex: true,
			},
		]);
		const read = (allowed: boolean) =>
			buildOsOutputLibrary({} as never, {
				organizationId: "org-1",
				viewer: { userIds: [] },
				creator: { kind: "user", id: "u-1" },
				search: "lighthouse",
				limit: 20,
				canReadRevision: async () => allowed,
				readRevision: mocks.outputQuery,
			});
		const visible = await read(true);
		expect(visible.items[0]?.match).toEqual(match);
		expect(visible.items[2]?.formerTitle).toBe("Lighthouse log");
		const { items } = await read(false);
		expect(items).toEqual([]);
	});

	it("does not reveal a body match or its location without source access", async () => {
		mocks.list.mockResolvedValue([
			{ ...indexRow({ outputKind: "sheet" }), cellLocation: "1:2:1" },
		]);
		const result = await buildOsOutputLibrary({} as never, {
			organizationId: "org-1",
			viewer: { userIds: [] },
			creator: { kind: "user", id: "u-1" },
			search: "finch",
			limit: 1,
			canReadRevision: async () => false,
			readRevision: mocks.outputQuery,
		});
		expect(result).toEqual({ items: [], truncated: false });
	});
});
