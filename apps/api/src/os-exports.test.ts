import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	output: vi.fn(),
	object: vi.fn(),
	member: vi.fn(),
	validate: vi.fn(),
	revision: vi.fn(),
	authorize: vi.fn(),
}));
vi.mock("./rpc/os-share-authorization", async (original) => ({
	...(await original<Record<string, unknown>>()),
	authorizeOsOutputExportRecipient: mocks.authorize,
}));
vi.mock("@tedix/auth/jwt", async (original) => ({
	...(await original<Record<string, unknown>>()),
	validateToken: mocks.validate,
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/query-client", () => ({ createDbQueryClient: () => ({}) }));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationByDescopeId: async () => ({ id: "local-org" }),
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberAccessByUserId: mocks.member,
}));
vi.mock("./services/workspace-output-storage-reads", () => ({
	getOsOutput: mocks.output,
}));

vi.mock("./services/workspace-output-revisions", () => ({
	readFullOutputRevision: mocks.revision,
}));

import worker from "./worker-app";

const env = {
	API_URL: "http://localhost:8790",
	OS_URL: "http://localhost:3030",
	ENVIRONMENT: "development",
	DESCOPE_PROJECT_ID: "local-development-disabled",
	TEDIX_LOCAL_DEMO_ENABLED: "true",
	R2_BUCKET: { get: mocks.object },
	API_RATE_LIMITER: { limit: async () => ({ success: true }) },
};
const request = (
	overrides = {},
	headers: Record<string, string> = {
		Authorization: "Bearer tedix-local-demo",
	},
	file = "rev-2.docx",
) =>
	worker.fetch(
		new Request(`http://api/os-exports/output-1/${file}`, { headers }),
		{ ...env, ...overrides } as unknown as CloudflareEnv,
		{} as ExecutionContext,
	);
beforeEach(() => {
	vi.clearAllMocks();
	mocks.validate.mockRejectedValue(new Error("invalid token"));
	mocks.output.mockResolvedValue({
		id: "output-1",
		title: "",
		kind: "document",
	});
	mocks.revision.mockResolvedValue({
		id: "revision-2",
		content: '{"kind":"document","blocks":[]}',
		accessEnvelope: '{"version":1,"sources":[]}',
	});
	mocks.authorize.mockResolvedValue(true);
	mocks.member.mockResolvedValue(null);
	mocks.object.mockResolvedValue({ body: "docx-bytes", size: 10 });
});
describe("authenticated output exports", () => {
	it.each([
		["md", "text/markdown; charset=utf-8"],
		["html", "text/html; charset=utf-8"],
	])(
		"serves %s only as a sandboxed authenticated attachment",
		async (extension, mime) => {
			const response = await worker.fetch(
				new Request(`http://api/os-exports/output-1/rev-2.${extension}`, {
					headers: { Authorization: "Bearer tedix-local-demo" },
				}),
				env as unknown as CloudflareEnv,
				{} as ExecutionContext,
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Type")).toBe(mime);
			expect(response.headers.get("Content-Disposition")).toBe(
				`attachment; filename="rev-2.${extension}"`,
			);
			expect(response.headers.get("Content-Security-Policy")).toContain(
				"sandbox;",
			);
			expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		},
	);
	it.each([
		["pdf", "rev-2.pdf"],
		["pptx", "rev-2.pptx"],
	])(
		"suggests the presentation title without a revision for %s downloads",
		async (extension, name) => {
			mocks.output.mockResolvedValue({
				id: "output-1",
				title: "Launch canvas",
				kind: "presentation",
			});
			const response = await request({}, undefined, name);
			expect(response.status).toBe(200);
			expect(response.headers.get("Content-Disposition")).toContain(
				`filename*=UTF-8''Launch%20canvas.${extension}`,
			);
			expect(response.headers.get("Content-Disposition")).not.toContain(
				"(rev 2)",
			);
		},
	);
	it("keeps revision details in document PDF filenames", async () => {
		mocks.output.mockResolvedValue({
			id: "output-1",
			title: "Meeting notes",
			kind: "document",
		});
		const response = await request({}, undefined, "rev-2.pdf");
		expect(response.headers.get("Content-Disposition")).toContain(
			`filename*=UTF-8''Meeting%20notes%20%28rev%202%29.pdf`,
		);
	});
	it.each(["docx", "xlsx"])(
		"checks access to a comment-bearing %s download",
		async (extension) => {
			const file = `rev-2-comments-10000000-0000-4000-8000-000000000001.${extension}`;
			mocks.output.mockResolvedValue({
				id: "output-1",
				title: "Budget",
				kind: extension === "xlsx" ? "sheet" : "document",
			});
			if (extension === "xlsx") {
				mocks.object.mockResolvedValue({ body: "xlsx-bytes", size: 10 });
			}
			expect((await request({}, {}, file)).status).toBe(401);
			mocks.authorize.mockResolvedValueOnce(false);
			expect((await request({}, undefined, file)).status).toBe(403);
			expect(mocks.authorize).toHaveBeenLastCalledWith(
				expect.any(Request),
				expect.anything(),
				expect.objectContaining({ commentOutputId: "output-1" }),
			);
			expect(mocks.object).not.toHaveBeenCalled();
			const served = await request({}, undefined, file);
			expect(served.headers.get("content-disposition")).toContain(
				`with%20comments.${extension}`,
			);
			expect(await served.text()).toBe(`${extension}-bytes`);
			expect(mocks.object).toHaveBeenCalledWith(
				`os-exports/local-org/output-1/${file}`,
			);
		},
	);
	it("denies retained export bytes after source access is revoked", async () => {
		mocks.authorize.mockResolvedValue(false);
		expect((await request()).status).toBe(403);
		expect(mocks.object).not.toHaveBeenCalled();
	});
	it("requires the filename revision to belong to the output", async () => {
		mocks.revision.mockResolvedValue(undefined);
		expect((await request()).status).toBe(404);
		expect(mocks.authorize).not.toHaveBeenCalled();
		expect(mocks.object).not.toHaveBeenCalled();
	});
	it.each([
		{ ENVIRONMENT: "production" },
		{ DESCOPE_PROJECT_ID: "real-project" },
		{ TEDIX_LOCAL_DEMO_ENABLED: "false" },
	])(
		"rejects a demo credential outside the explicit local lane: %j",
		async (overrides) => {
			expect((await request(overrides)).status).toBe(401);
			expect(mocks.object).not.toHaveBeenCalled();
		},
	);
	it("requires a credential", async () => {
		expect((await request({}, {})).status).toBe(401);
	});
	it("does not read an export outside the resolved organization", async () => {
		mocks.output.mockResolvedValue(null);
		expect((await request()).status).toBe(404);
		expect(mocks.object).not.toHaveBeenCalled();
	});
	it("rejects a tenant override without membership", async () => {
		expect(
			(
				await request(
					{},
					{
						Authorization: "Bearer tedix-local-demo",
						"X-Tedix-Tenant-Id": "other-tenant",
					},
				)
			).status,
		).toBe(403);
		expect(mocks.object).not.toHaveBeenCalled();
	});
});
