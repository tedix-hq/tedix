import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { requireCanonicalHumanOwner } from "./artifact-release-access";
import {
	createRedactedArtifactRevision,
	decideArtifactRelease,
	getArtifactReleaseReview,
} from "./artifact-release-review";
import { getArtifactReleaseSourcePreview } from "./artifact-release-source";

const mocks = vi.hoisted(() => ({
	appendReview: vi.fn(),
	authorizeSources: vi.fn(),
	createCandidate: vi.fn(),
	getCandidate: vi.fn(),
	getActiveApproval: vi.fn(),
	getConversation: vi.fn(),
	getEvent: vi.fn(),
	getHead: vi.fn(),
	getMember: vi.fn(),
	getReceipt: vi.fn(),
	getTediArtifact: vi.fn(),
	isConversationDeleted: vi.fn(),
	parseEnvelope: vi.fn(),
	publishArtifact: vi.fn(),
	readArtifact: vi.fn(),
	resolveConversationAccess: vi.fn(),
}));

vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: mocks.getMember,
}));
vi.mock("@tedix/db/queries/cognitive-runtime", () => ({
	getTediArtifact: mocks.getTediArtifact,
}));
vi.mock("@tedix/db/queries/tedi-runtime-event-writes", () => ({
	getTediRuntimeEventById: mocks.getEvent,
}));
vi.mock("@tedix/db/queries/tedi-conversations", () => ({
	isTediConversationDeleted: mocks.isConversationDeleted,
}));
vi.mock("@tedix/db/queries/kernel-conversations/reads", () => ({
	getKernelConversation: mocks.getConversation,
}));
vi.mock("@tedix/db/queries/artifact-policy/releases", () => ({
	appendArtifactReleaseReview: mocks.appendReview,
	createArtifactRedactionCandidate: mocks.createCandidate,
	getArtifactContributionReceiptForRelease: mocks.getReceipt,
	getArtifactRedactionCandidate: mocks.getCandidate,
	getArtifactReleaseReviewHead: mocks.getHead,
	getActiveArtifactReleaseApproval: mocks.getActiveApproval,
}));
vi.mock("../kernel/conversation-access", () => ({
	resolveKernelConversationAccess: mocks.resolveConversationAccess,
}));
vi.mock("./os-derived-resource-access", () => ({
	authorizeDerivedOutputSources: mocks.authorizeSources,
	parseDerivedAccessEnvelope: mocks.parseEnvelope,
}));
vi.mock("./artifact-immutable-publication", () => ({
	publishImmutablePrivateTextArtifact: mocks.publishArtifact,
	readVerifiedPrivateTextArtifact: mocks.readArtifact,
}));

const parent = {
	id: "parent-1",
	organizationId: "org-1",
	tediId: "tedi-1",
	conversationId: "conversation-1",
	runId: "run-1",
	messageId: null,
	kind: "file" as const,
	name: "original.txt",
	mimeType: "text/plain; charset=utf-8",
	uri: "r2://test-tedi-artifacts/private/original",
	sizeBytes: 8,
	metadata: null,
	accessClassification: "runtime_private" as const,
	contentDigest: "a".repeat(64),
	producerExecutionId: null,
	accessEnvelope: null,
	publicationState: "ready" as const,
	createdAt: "2026-09-23T10:00:00.000Z",
};
const child = {
	...parent,
	id: "child-1",
	name: "redacted.txt",
	contentDigest: "b".repeat(64),
};
const candidate = {
	id: "candidate-1",
	organizationId: "org-1",
	tediId: "tedi-1",
	parentArtifactId: parent.id,
	parentContentDigest: parent.contentDigest,
	childArtifactId: child.id,
	childContentDigest: child.contentDigest,
	idempotencyKey: "key-1",
	createdByMemberId: "member-1",
	createdByUserId: "user-1",
	createdAt: "2026-09-23T10:00:00.000Z",
};
const member = {
	id: "member-1",
	organizationId: "org-1",
	userId: "user-1",
	descopeUserId: "descope-1",
	role: "owner",
	status: "active",
};
const receipt = {
	id: "receipt-1",
	organizationId: "org-1",
	tediId: "tedi-1",
	artifactId: parent.id,
	producerRuntimeEventId: "event-1",
	conversationId: parent.conversationId,
	runId: parent.runId,
	contentDigest: parent.contentDigest,
	observationDigest:
		"4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", // SHA-256 of "[]"
	observations: [],
	completeness: "observed_prefix",
	createdAt: parent.createdAt,
};
const producer = {
	id: receipt.producerRuntimeEventId,
	organizationId: receipt.organizationId,
	tediId: receipt.tediId,
	conversationId: receipt.conversationId,
	runId: receipt.runId,
	kind: "tool.completed",
	payload: {
		artifactContributionReceipt: {
			version: 1,
			artifactIds: [parent.id],
			completeness: receipt.completeness,
			observations: receipt.observations,
		},
	},
};

function context(overrides: Partial<BaseContext> = {}): BaseContext {
	return {
		authType: "user",
		organizationId: "org-1",
		userId: "user-1",
		user: { sub: "descope-1" },
		db: {} as BaseContext["db"],
		env: { TEDI_R2_BUCKET: {} } as CloudflareEnv,
		headers: new Headers(),
		url: new URL("https://api.tedix.test"),
		...overrides,
	} as BaseContext;
}

function previewSource() {
	return getArtifactReleaseSourcePreview(context(), {
		tediId: parent.tediId,
		sourceArtifactId: parent.id,
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getMember.mockResolvedValue(member);
	mocks.getConversation.mockResolvedValue({ id: parent.conversationId });
	mocks.isConversationDeleted.mockResolvedValue(false);
	mocks.resolveConversationAccess.mockResolvedValue({ allowed: true });
	mocks.getReceipt.mockResolvedValue(receipt);
	mocks.getEvent.mockResolvedValue(producer);
	mocks.readArtifact.mockImplementation(async (_bucket, artifact) => ({
		bytes: new TextEncoder().encode(artifact.id),
		text: artifact.id,
	}));
	mocks.getTediArtifact.mockImplementation(async (_db, input) =>
		input.artifactId === parent.id
			? parent
			: input.artifactId === child.id
				? child
				: null,
	);
	mocks.getCandidate.mockResolvedValue(candidate);
	mocks.getHead.mockResolvedValue(null);
	mocks.getActiveApproval.mockResolvedValue(null);
});

describe("artifact release review service", () => {
	it.each([
		["non-user session", { authType: "apikey" }],
		["tedi", { tediId: "tedi-1" }],
		["missing authenticated subject", { user: {} }],
		["mismatched canonical user", { userId: "other-user" }],
		["inactive owner", {}, { ...member, status: "deactivated" }],
		["non-owner", {}, { ...member, role: "admin" }],
	] as const)("rejects %s authority", async (_label, overrides, membership) => {
		if (membership) mocks.getMember.mockResolvedValueOnce(membership);
		await expect(
			requireCanonicalHumanOwner(context(overrides as Partial<BaseContext>)),
		).rejects.toMatchObject({ reason: "forbidden" });
	});

	it.each([
		["missing", null],
		["unavailable", { ...receipt, completeness: "unavailable" }],
		["wrong run", { ...receipt, runId: "other-run" }],
		["malformed", { ...receipt, observations: [{}] }],
	] as const)("denies %s contribution evidence", async (_label, evidence) => {
		mocks.getReceipt.mockResolvedValueOnce(evidence);
		await expect(previewSource()).rejects.toMatchObject({
			reason: "unavailable",
		});
	});

	it("denies a contribution whose canonical producer event does not match", async () => {
		mocks.getEvent.mockResolvedValueOnce({
			...producer,
			runId: "foreign-run",
		});
		await expect(previewSource()).rejects.toMatchObject({
			reason: "unavailable",
		});
	});

	it("denies a governed Gadget source when access is lost", async () => {
		const accessEnvelope = { version: 1, sources: [] };
		mocks.getTediArtifact.mockResolvedValue({
			...parent,
			producerExecutionId: "execution-1",
			accessEnvelope,
		});
		mocks.parseEnvelope.mockReturnValue(accessEnvelope);
		mocks.authorizeSources.mockResolvedValue(false);
		await expect(previewSource()).rejects.toMatchObject({
			reason: "unavailable",
		});
	});

	it("denies previews to owners without conversation access", async () => {
		mocks.resolveConversationAccess.mockResolvedValue({ allowed: false });
		await expect(previewSource()).rejects.toMatchObject({
			reason: "forbidden",
		});
	});

	it("accepts canonical Think evidence only while the conversation is not deleted", async () => {
		mocks.getConversation.mockResolvedValue(null);
		await expect(previewSource()).resolves.toMatchObject({
			sourceStatus: "unknown_history",
		});
		mocks.isConversationDeleted.mockResolvedValue(true);
		await expect(previewSource()).rejects.toMatchObject({
			reason: "forbidden",
		});
	});

	it("pins the expected parent digest before creating a child", async () => {
		await expect(
			createRedactedArtifactRevision(context(), {
				tediId: "tedi-1",
				parentArtifactId: parent.id,
				expectedParentDigest: "c".repeat(64),
				content: "redacted",
				idempotencyKey: "key-1",
			}),
		).rejects.toMatchObject({ reason: "conflict" });
		expect(mocks.publishArtifact).not.toHaveBeenCalled();
	});

	it("records the owner's exact redaction attestation and only replays an exact approval", async () => {
		const approval = {
			candidateId: candidate.id,
			tediId: candidate.tediId,
			expectedReviewHeadId: candidate.id,
			childContentDigest: child.contentDigest,
			eventType: "approved" as const,
			attestation: "reviewed exact redaction",
		};
		const { decision } = await decideArtifactRelease(context(), approval);
		const [, recorded] = mocks.appendReview.mock.calls[0]!;
		expect(recorded).toMatchObject({
			attestation: approval.attestation,
			childContentDigest: child.contentDigest,
			reviewerDescopeUserId: member.descopeUserId,
		});
		mocks.getHead.mockResolvedValue(recorded);
		await expect(
			decideArtifactRelease(context(), approval),
		).resolves.toMatchObject({
			decision: { reviewId: decision.reviewId },
		});
		await expect(
			decideArtifactRelease(context(), {
				...approval,
				attestation: "changed attestation",
			}),
		).rejects.toMatchObject({ reason: "conflict" });
		expect(mocks.appendReview).toHaveBeenCalledOnce();
	});

	it("keeps exact revocation controls visible when private previews are unavailable", async () => {
		const approval = { id: "approval-1", eventType: "approved" };
		mocks.getHead.mockResolvedValue(approval);
		mocks.getActiveApproval.mockResolvedValue({ approval });
		mocks.readArtifact.mockRejectedValue(new Error("R2 unavailable"));

		const target = {
			tediId: candidate.tediId,
			candidateId: candidate.id,
		};
		await expect(
			getArtifactReleaseReview(context(), {
				...target,
				organizationId: candidate.organizationId,
			}),
		).resolves.toMatchObject({
			childContentDigest: child.contentDigest,
			reviewability: "unavailable",
			reviewHeadId: approval.id,
			activeApprovalId: approval.id,
			parentPreview: null,
			candidatePreview: null,
		});

		const revocation = {
			...target,
			expectedReviewHeadId: approval.id,
			childContentDigest: child.contentDigest,
			eventType: "revoked" as const,
			attestation: "withdraw during outage",
		};

		await expect(
			decideArtifactRelease(context(), {
				...revocation,
				eventType: "approved",
				attestation: "approve while unavailable",
			}),
		).rejects.toMatchObject({ reason: "unavailable" });
		expect(mocks.appendReview).not.toHaveBeenCalled();

		const { decision, review } = await decideArtifactRelease(
			context(),
			revocation,
		);
		expect(review).toBeNull();
		mocks.getHead.mockResolvedValue(mocks.appendReview.mock.calls[0]![1]);
		await expect(
			decideArtifactRelease(context(), revocation),
		).resolves.toMatchObject({
			decision: { eventType: "revoked", reviewId: decision.reviewId },
		});
		expect(mocks.appendReview).toHaveBeenCalledOnce();
	});
});
