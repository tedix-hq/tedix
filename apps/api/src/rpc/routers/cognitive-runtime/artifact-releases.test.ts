import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ArtifactReleaseReviewError } from "../../../services/artifact-release-access";
import type { BaseContext } from "../../orpc";
import {
	approveArtifactReleaseRoute,
	getArtifactReleaseReviewRoute,
	revokeArtifactReleaseRoute,
} from "./artifact-releases";

const mocks = vi.hoisted(() => ({
	decide: vi.fn(),
	getReview: vi.fn(),
	getTarget: vi.fn(),
	getMember: vi.fn(),
	getTediForOrg: vi.fn(),
}));

vi.mock("../../../services/artifact-release-review", () => ({
	createRedactedArtifactRevision: vi.fn(),
	decideArtifactRelease: mocks.decide,
	getArtifactReleaseReview: mocks.getReview,
	getArtifactReleaseTarget: mocks.getTarget,
}));

vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByUserId: mocks.getMember,
}));

vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediByIdForOrganization: mocks.getTediForOrg,
}));

const organizationId = "org-1";
const candidate = { tediId: "tedi-1", candidateId: "candidate-1" };
const decisionTarget = { ...candidate, childContentDigest: "a".repeat(64) };
const approval = {
	...decisionTarget,
	expectedReviewHeadId: candidate.candidateId,
	acknowledgeIncompleteSourceHistory: true as const,
	attestation: "reviewed exact bytes",
};
const revocation = {
	...decisionTarget,
	expectedApprovalId: "approval-1",
	reason: "withdraw during outage",
};
const owner = {
	id: "member-1",
	role: "owner",
	status: "active",
	userId: "user-1",
	descopeUserId: "descope-1",
};
const ownerToken = {
	aud: "test",
	dct: "tenant-1",
	exp: 2,
	iat: 1,
	iss: "https://auth.tedix.test",
	permissions: ["tedis:read", "tedis:update"],
	roles: [],
	sub: "descope-1",
	su: true,
};
const router = {
	get: getArtifactReleaseReviewRoute,
	approve: approveArtifactReleaseRoute,
	revoke: revokeArtifactReleaseRoute,
};

function client(overrides: Partial<BaseContext> = {}) {
	return createRouterClient(router, {
		context: {
			authType: "user",
			db: {} as BaseContext["db"],
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			headers: new Headers(),
			organizationId,
			userId: owner.userId,
			user: ownerToken,
			...overrides,
		} as BaseContext,
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getMember.mockResolvedValue(owner);
	mocks.getTediForOrg.mockImplementation(async (_db, tediId, orgId) =>
		tediId === candidate.tediId && orgId === organizationId
			? { id: tediId, organizationId: orgId }
			: undefined,
	);
});

describe("artifact release routes", () => {
	it.each<[string, Partial<BaseContext>]>([
		["tedi", { authType: "tedi", tediId: candidate.tediId }],
		[
			"external agent",
			{ authType: "service-binding", externalAgentPrincipalId: "agent-1" },
		],
		[
			"API key",
			{
				authType: "apikey",
				apiKey: { id: "key-1", organizationId, scopes: ["tedis:read"] },
			},
		],
	])(
		"denies release reviews to a scoped %s caller",
		async (_label, principal) => {
			const machine = client({
				user: undefined,
				serviceAccount: { clientId: "machine-1" },
				tediScopes: ["tedis:read"],
				...principal,
			});
			await expect(machine.get(candidate)).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("interactive human owner"),
			});
			expect(mocks.getReview).not.toHaveBeenCalled();
		},
	);

	it("denies release reviews to a human admin who is not the owner", async () => {
		mocks.getMember.mockResolvedValueOnce({ ...owner, role: "admin" });
		await expect(client().get(candidate)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.getReview).not.toHaveBeenCalled();
	});

	it("denies an owner from another organization before candidate lookup", async () => {
		await expect(
			client({ organizationId: "org-2" }).get(candidate),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.getReview).not.toHaveBeenCalled();
	});

	it("scopes candidate and source lookups to the authorized tedi and organization", async () => {
		mocks.getReview.mockResolvedValueOnce(null);
		mocks.getTarget.mockResolvedValueOnce({
			review: null,
			sourcePreview: null,
		});
		const ownerClient = client();
		await ownerClient.get(candidate);
		await ownerClient.get({
			tediId: candidate.tediId,
			sourceArtifactId: "parent-1",
		});
		expect(mocks.getReview).toHaveBeenCalledWith(expect.anything(), {
			...candidate,
			organizationId,
		});
		expect(mocks.getTarget).toHaveBeenCalledWith(expect.anything(), {
			artifactId: "parent-1",
			tediId: candidate.tediId,
			organizationId,
		});
	});

	it("requires fresh step-up for both approval and revocation", async () => {
		const unstepped = client({ user: { ...ownerToken, su: false } });
		await expect(unstepped.approve(approval)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(unstepped.revoke(revocation)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.decide).not.toHaveBeenCalled();
	});

	it("uses the requested approval as the revocation fence even without a preview", async () => {
		mocks.decide.mockResolvedValueOnce({
			review: null,
			decision: {
				reviewId: "revocation-1",
				eventType: "revoked",
				candidateId: candidate.candidateId,
				childContentDigest: decisionTarget.childContentDigest,
			},
		});
		await client().revoke(revocation);
		expect(mocks.decide).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				...decisionTarget,
				expectedReviewHeadId: revocation.expectedApprovalId,
				eventType: "revoked",
				attestation: revocation.reason,
			}),
		);
	});

	it("maps preview unavailability to SERVICE_UNAVAILABLE", async () => {
		mocks.getReview.mockRejectedValueOnce(
			new ArtifactReleaseReviewError("unavailable", "preview unavailable"),
		);
		await expect(client().get(candidate)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	it.each([
		[
			"missing acknowledgement",
			{ acknowledgeIncompleteSourceHistory: false as true },
		],
		["blank attestation", { attestation: " " }],
	] as const)(
		"rejects approval with %s before recording a decision",
		async (_label, invalid) => {
			await expect(
				client().approve({ ...approval, ...invalid }),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(mocks.decide).not.toHaveBeenCalled();
		},
	);
});
