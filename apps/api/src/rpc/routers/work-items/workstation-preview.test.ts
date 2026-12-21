import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	author: vi.fn(),
	attempt: vi.fn(),
	authority: vi.fn(),
	tedi: vi.fn(),
	fetch: vi.fn(),
	evidence: vi.fn(),
}));

vi.mock("./access-guards", async (original) => ({
	...(await original<Record<string, unknown>>()),
	assertWorkItemAccess: mocks.access,
	requireOwnerAdminWorkItemAuthor: mocks.author,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getAuthoritativeWorkItemAttempt: mocks.attempt,
}));
vi.mock("@tedix/db/queries/workstation-lease-bundle", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getWorkstationInspectionAuthority: mocks.authority,
}));
vi.mock("@tedix/db/queries/tedi-reads", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediByIdForOrganization: mocks.tedi,
}));
vi.mock("@tedix/db/queries/work-items/evidence", async (original) => ({
	...(await original<Record<string, unknown>>()),
	submitWorkItemEvidence: mocks.evidence,
}));

import {
	openAttemptWorkstationPreviewProcedure,
	revokeAttemptWorkstationPreviewProcedure,
} from "./workstation-preview";

const workItemId = "11111111-1111-4111-8111-111111111111";
const attemptId = "22222222-2222-4222-8222-222222222222";

const preview = {
	id: "preview-1",
	mode: "computer_port",
	port: 3000,
	path: "/",
	declaredAt: "2026-11-30T00:00:00.000Z",
	expiresAt: "2026-12-01T00:00:00.000Z",
	revokedAt: null,
	leaseId: "lease-1",
	workstationId: "ws-1",
	sessionId: "session-1",
	attemptId,
	workItemId,
};

const openResult = {
	preview,
	status: 200,
	contentType: "text/html",
	bodyBase64: "aGVsbG8=",
	truncated: false,
	fetchedAt: "2026-11-30T00:00:30.000Z",
};

function makeContext(userRole = "owner") {
	return {
		db: "db",
		env: { TEDI_SERVICE: { fetch: mocks.fetch } },
		headers: new Headers(),
		authType: "user",
		user: { id: `${userRole}-1` },
		userRole,
	} as unknown as BaseContext;
}

function client(context = makeContext()) {
	return createRouterClient(
		{
			openAttemptWorkstationPreview: openAttemptWorkstationPreviewProcedure,
			revokeAttemptWorkstationPreview: revokeAttemptWorkstationPreviewProcedure,
		},
		{ context },
	);
}

describe("OS workstation preview proxy", () => {
	beforeEach(() => {
		mocks.access
			.mockReset()
			.mockResolvedValue({ id: "work-1", orgId: "org-1" });
		mocks.author.mockReset().mockResolvedValue("owner-1");
		mocks.attempt.mockReset().mockResolvedValue({
			id: "attempt-1",
			executorType: "tedi",
			executorId: "tedi-1",
			executorSessionId: "tedi-session-1",
			externalSessionKey: null,
		});
		mocks.tedi.mockReset().mockResolvedValue({ id: "tedi-1", slug: "cto" });
		mocks.authority.mockReset().mockResolvedValue({
			workstation: { id: "ws-1" },
			workstationLease: { id: "lease-1", bodyGenerationId: "generation-1" },
		});
		mocks.fetch.mockReset().mockResolvedValue(Response.json(openResult));
		mocks.evidence.mockReset().mockResolvedValue({
			id: "evidence-1",
			claimKey: "workstation_preview",
			kind: "annotation",
			uri: "workstation-preview://attempt-1/preview-1",
			label: "QA pass",
		});
	});

	it("attaches the opened capture as workstation_preview Work evidence when annotated", async () => {
		const result = await client().openAttemptWorkstationPreview({
			id: workItemId,
			attemptId,
			previewId: "preview-1",
			annotation: "QA pass",
		});
		expect(result.evidence?.id).toBe("evidence-1");
		expect(mocks.evidence).toHaveBeenCalledWith("db", {
			orgId: "org-1",
			workItemId: "work-1",
			attemptId: "attempt-1",
			externalSessionKey: undefined,
			claimKey: "workstation_preview",
			kind: "annotation",
			uri: "workstation-preview://attempt-1/preview-1",
			mediaType: "text/html",
			label: "QA pass",
			submittedBy: {
				type: "tedi",
				id: "tedi-1",
				sessionId: "tedi-session-1",
			},
			metadata: {
				previewId: "preview-1",
				port: 3000,
				sessionId: "session-1",
				status: 200,
				fetchedAt: "2026-11-30T00:00:30.000Z",
			},
		});
	});

	it("opens an unannotated preview with server-derived authority without writing evidence", async () => {
		const result = await client().openAttemptWorkstationPreview({
			id: workItemId,
			attemptId,
			previewId: "preview-1",
			port: 3000,
			path: "/status",
		});
		expect(result.bodyBase64).toBe(openResult.bodyBase64);
		expect(result.evidence).toBeNull();
		expect(mocks.evidence).not.toHaveBeenCalled();
		const request = mocks.fetch.mock.calls[0]![0] as Request;
		expect(request.url).toBe("https://tedi/api/admin/workstation/preview/open");
		expect(request.headers.get("X-Tedix-Org-Id")).toBe("org-1");
		expect(request.headers.get("X-Tedix-Tedi-Id")).toBe("tedi-1");
		expect(await request.json()).toEqual({
			id: workItemId,
			attemptId,
			previewId: "preview-1",
			port: 3000,
			path: "/status",
			leaseId: "lease-1",
			workstationId: "ws-1",
			workItemId: "work-1",
			generationId: "generation-1",
		});
	});

	it("denies a caller without secrets:manage before reaching the tedi", async () => {
		await expect(
			client(makeContext("member")).openAttemptWorkstationPreview({
				id: workItemId,
				attemptId,
				previewId: "preview-1",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("refuses an Attempt that is not a tedi executor", async () => {
		mocks.attempt.mockResolvedValue({
			id: "attempt-1",
			executorType: "external_agent",
			executorId: "agent-1",
		});
		await expect(
			client().openAttemptWorkstationPreview({
				id: workItemId,
				attemptId,
				previewId: "preview-1",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("refuses a lease without a body generation", async () => {
		mocks.authority.mockResolvedValue({
			workstation: { id: "ws-1" },
			workstationLease: { id: "lease-1", bodyGenerationId: null },
		});
		await expect(
			client().openAttemptWorkstationPreview({
				id: workItemId,
				attemptId,
				previewId: "preview-1",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("refuses an unparseable tedi response", async () => {
		mocks.fetch.mockResolvedValue(Response.json({ unexpected: true }));
		await expect(
			client().openAttemptWorkstationPreview({
				id: workItemId,
				attemptId,
				previewId: "preview-1",
			}),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
	});

	it("revokes the declared preview through the lease-bound path", async () => {
		mocks.fetch.mockResolvedValue(Response.json({ preview }));
		await client().revokeAttemptWorkstationPreview({
			id: workItemId,
			attemptId,
			previewId: "preview-1",
		});
		const request = mocks.fetch.mock.calls[0]![0] as Request;
		expect(request.url).toBe(
			"https://tedi/api/admin/workstation/preview/revoke",
		);
		expect(await request.json()).toEqual({
			id: workItemId,
			attemptId,
			previewId: "preview-1",
			leaseId: "lease-1",
			workstationId: "ws-1",
			workItemId: "work-1",
			generationId: "generation-1",
		});
	});
});
