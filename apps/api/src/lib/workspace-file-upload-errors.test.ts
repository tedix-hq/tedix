import "@tedix/db/test/register-mocked-d1-client";
import { type WorkspaceFileManifest } from "@tedix/api-contract/schemas/workspace-files";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { uploadWorkspaceFilePart } from "./workspace-file-routes";
import { workspaceFileSignature } from "./workspace-files";

const queries = vi.hoisted(() => ({ getWorkspace: vi.fn() }));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: queries.getWorkspace,
}));
vi.mock("../rpc/orpc", () => ({ createContext: vi.fn() }));
vi.mock("../rpc/routers/os-workspace-files", () => ({ getFile: vi.fn() }));
vi.mock("../rpc/routers/work-items/task-files", () => ({
	getTaskFileProcedure: vi.fn(),
}));

const params = {
	organizationId: "fictional-upload-org",
	workspaceId: "10000000-0000-4000-8000-000000000001",
	resourceId: "10000000-0000-4000-8000-000000000002",
	partNumber: "1",
};
const secret = "local-upload-secret";

async function fixture(
	options: {
		chunks?: number[];
		declared?: string;
		manifest?: "expired";
		signature?: "invalid" | "expired";
		openStream?: boolean;
	} = {},
) {
	const routeParams = params;
	const manifest: WorkspaceFileManifest = {
		...params,
		filename: "local-fixture.bin",
		mimeType: "application/octet-stream",
		size: 10,
		uploadId: "local-private-upload-id",
		createdByKind: "user",
		createdById: "local-private-row-id",
		createdAt: new Date().toISOString(),
		expiresAt: new Date(
			Date.now() + (options.manifest === "expired" ? -1000 : 60_000),
		).toISOString(),
	};
	const get = vi.fn(async () => ({ json: async () => manifest }));
	const uploadPart = vi.fn(async () => ({ partNumber: 1, etag: "local-etag" }));
	const resumeMultipartUpload = vi.fn(() => ({ uploadPart }));
	const env = {
		SECRETS_MASTER_KEY: secret,
		DB: {},
		SKILL_ARTIFACTS: { get, resumeMultipartUpload },
	} as unknown as CloudflareEnv;
	const exp =
		Math.floor(Date.now() / 1000) + (options.signature === "expired" ? -1 : 60);
	const sig =
		options.signature === "invalid"
			? "invalid-local-signature"
			: await workspaceFileSignature(
					secret,
					`upload:${Number(routeParams.partNumber)}`,
					params.organizationId,
					params.workspaceId,
					params.resourceId,
					exp,
				);
	const url = new URL("https://upload.example.test/part");
	url.searchParams.set("exp", String(exp));
	url.searchParams.set("sig", sig);
	const cancel = vi.fn();
	const chunks = [...(options.chunks ?? [4, 6])];
	const pull = vi.fn(
		(controller: ReadableStreamDefaultController<Uint8Array>) => {
			const size = chunks.shift();
			if (size !== undefined) controller.enqueue(new Uint8Array(size).fill(83));
			else if (!options.openStream) controller.close();
		},
	);
	const body = new ReadableStream<Uint8Array>(
		{ pull, cancel },
		{ highWaterMark: 0 },
	);
	const init: RequestInit & { duplex: "half" } = {
		method: "PUT",
		body,
		duplex: "half",
		headers:
			options.declared === undefined
				? undefined
				: { "Content-Length": options.declared },
	};
	const request = new Request(url, init);
	return {
		request,
		env,
		routeParams,
		get,
		uploadPart,
		resumeMultipartUpload,
		cancel,
		pull,
		sig,
	};
}

beforeEach(() => {
	queries.getWorkspace.mockReset().mockResolvedValue({ status: "active" });
});

describe("workspace upload rejections", () => {
	it.each([
		{
			name: "declared size mismatch",
			options: { declared: "9" },
			status: 400,
		},
		{
			name: "streamed oversize",
			options: { chunks: [4, 7, 1], openStream: true },
			status: 413,
		},
		{
			name: "expired manifest",
			options: { manifest: "expired" as const },
			status: 410,
		},
		{
			name: "invalid signature",
			options: { signature: "invalid" as const },
			status: 403,
		},
		{
			name: "expired signature",
			options: { signature: "expired" as const },
			status: 403,
		},
		{
			name: "inactive workspace",
			options: {},
			workspace: { status: "archived" },
			status: 404,
		},
	])(
		"rejects $name without uploading or exposing capability material",
		async (test) => {
			const f = await fixture(test.options);
			if ("workspace" in test)
				queries.getWorkspace.mockResolvedValue(test.workspace);
			const response = await uploadWorkspaceFilePart(
				f.request,
				f.env,
				f.routeParams,
			);
			expect(response.status).toBe(test.status);
			const text = await response.text();
			for (const sensitive of [
				secret,
				f.sig,
				params.organizationId,
				params.workspaceId,
				params.resourceId,
				"local-private-upload-id",
				"local-private-row-id",
				"SSSS",
			])
				expect(text).not.toContain(sensitive);
			expect(f.resumeMultipartUpload).not.toHaveBeenCalled();
			expect(f.uploadPart).not.toHaveBeenCalled();
			if (test.status === 403) {
				expect(f.get).not.toHaveBeenCalled();
				expect(queries.getWorkspace).not.toHaveBeenCalled();
			}
		},
	);
});
