import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { repositoryCandidateContentDigest } from "@tedix/api-contract/utils/repository-candidate";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	author: vi.fn(),
	external: vi.fn(),
	authoritativeAttempt: vi.fn(),
	recordedAttempt: vi.fn(),
	record: vi.fn(),
	admission: vi.fn(),
	hydrate: vi.fn(),
	fetch: vi.fn(),
}));
vi.mock("./access-guards", async (original) => ({
	...(await original<Record<string, unknown>>()),
	assertWorkItemAccess: mocks.access,
	requireOwnerAdminWorkItemAuthor: mocks.author,
}));
vi.mock("../work-items-external-agent-session", () => ({
	verifiedExternalAgent: mocks.external,
}));
vi.mock("../work-items-tedi-access", () => ({ assertTediAccess: vi.fn() }));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt: mocks.authoritativeAttempt,
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", () => ({
	getRecordedWorkItemAttempt: mocks.recordedAttempt,
}));
vi.mock("@tedix/db/queries/work-items/attempt-repository", () => ({
	recordWorkAttemptRepositoryCandidate: mocks.record,
}));
vi.mock("../../../services/work-repository-candidate-access", () => ({
	assertRepositoryCandidateAdmission: mocks.admission,
}));
vi.mock("../../../services/work-repository-draft", async (original) => ({
	...(await original<Record<string, unknown>>()),
	hydrateRepositoryCandidate: mocks.hydrate,
}));
import {
	initializeRepositoryCandidate,
	readRepositoryCandidate,
	submitRepositoryCandidate,
	sealRepositoryCandidate,
} from "./repository-draft";
import { repositoryCandidateDescriptor } from "../../../services/work-repository-draft";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import type { WorkItem } from "@tedix/db/schema/work-items";

const id = "11111111-1111-4111-8111-111111111111",
	attemptId = "22222222-2222-4222-8222-222222222222",
	admissionId = "33333333-3333-4333-8333-333333333333";
const base = "a".repeat(40),
	files = { "README.md": "hello" };
const target = { id, attemptId };
const position = { generation: 0, revision: 0 };
const digest = repositoryCandidateContentDigest(files);
const snapshot = {
	position,
	canonical: { revision: 0, revisionId: base },
	files,
};
const unsealed = { snapshot, sealed: false, seal: null };
const repository = {
	version: 1,
	provider: "cloudflare_artifacts",
	status: "ready",
	mode: "create",
	repositoryId: "repo",
	repositoryName: "fixture",
	remote: "https://artifacts.example/fixture.git",
	defaultBranch: "main",
	sourceRepositoryName: null,
	sourceRef: null,
	baseRevision: null,
	workItemId: id,
	workItemVersion: 1,
	admissionSpecRevision: "spec",
	admissionId,
	attemptId,
	observedAt: "2026-11-01T00:00:00.000Z",
	reason: null,
};
const work = {
	id,
	orgId: "org",
	disposition: "accepted",
	completedAt: null,
	cancelledAt: null,
} as WorkItem;
let attempt: WorkAttempt;
const selected = [
	{ path: "README.md", blobRevision: "b".repeat(40), bytes: 5 },
];
type CandidateContext = Parameters<
	typeof readRepositoryCandidate
>[0]["context"];
function context(userRole: CandidateContext["userRole"] = "owner") {
	return {
		db: {},
		organizationId: "org",
		authType: "user",
		userRole,
		user: { sub: "human" },
		env: {
			APP_DRAFT_ROOM: {
				idFromName: (name: string) => name,
				get: () => ({ fetch: mocks.fetch }),
			},
		},
	} as unknown as CandidateContext;
}
function initialize(paths = ["README.md"]) {
	return initializeRepositoryCandidate({
		context: context(),
		input: { ...target, paths, expectedBaseRevision: base },
	});
}
function read(userRole?: CandidateContext["userRole"]) {
	return readRepositoryCandidate({ context: context(userRole), input: target });
}
async function seal() {
	return sealRepositoryCandidate({
		context: context(),
		input: {
			...target,
			expectedPosition: position,
			expectedContentDigest: await digest,
		},
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	attempt = {
		id: attemptId,
		orgId: "org",
		workItemId: id,
		admissionId,
		runtimeState: "running",
		expiresAt: "2099-01-01T00:00:00.000Z",
		metadata: { repository },
	} as WorkAttempt;
	mocks.access.mockResolvedValue(work);
	mocks.author.mockResolvedValue("human");
	mocks.authoritativeAttempt.mockResolvedValue(attempt);
	mocks.recordedAttempt.mockResolvedValue(attempt);
	mocks.admission.mockResolvedValue(undefined);
	mocks.external.mockResolvedValue({
		executor: {
			type: "external_agent",
			id: "principal",
			sessionId: "verified-session",
		},
		externalSessionKey: "session-fence",
	});
	mocks.hydrate.mockResolvedValue({ files, selected });
	mocks.record.mockImplementation(async (_db, params) => {
		attempt.metadata.repositoryCandidate = params.descriptor;
		return attempt;
	});
	mocks.fetch.mockImplementation(async () =>
		Response.json({ ...unsealed, contentDigest: await digest }),
	);
});

describe("Work repository candidate authority", () => {
	it("initializes as the verified executor and freezes the selection across retries", async () => {
		await expect(read()).rejects.toThrow("has not initialized");
		await initialize();
		expect(mocks.authoritativeAttempt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				orgId: work.orgId,
				workItemId: id,
				attemptId,
				executor: {
					type: "external_agent",
					id: "principal",
					sessionId: "verified-session",
				},
				sessionId: "verified-session",
				externalSessionKey: "session-fence",
			}),
		);
		const body = await (mocks.fetch.mock.calls[0]![0] as Request).json();
		expect(body).toMatchObject({
			files,
			actor: {
				key: "verified-session",
				kind: "external_agent",
				verified: true,
			},
		});
		await initialize();
		await expect(initialize(["other.txt"])).rejects.toThrow("different frozen");
		expect(mocks.record).toHaveBeenCalledTimes(1);
	});
	it("rejects changed admission before initializing a draft", async () => {
		mocks.admission.mockRejectedValueOnce(new Error("admission changed"));
		await expect(initialize()).rejects.toThrow("admission changed");
		expect(mocks.fetch).not.toHaveBeenCalled();
	});
	describe("with an initialized draft", () => {
		beforeEach(async () => {
			attempt.metadata.repositoryCandidate =
				await repositoryCandidateDescriptor({
					work,
					attempt,
					baseRevision: base,
					selected,
				});
		});

		it("denies owner browser writes without a verified executor", async () => {
			mocks.external.mockResolvedValue(null);
			const submit = () =>
				submitRepositoryCandidate({
					context: context(),
					input: {
						...target,
						submission: { ...position, clientId: "client", seq: 1, change: [] },
					},
				});
			for (const write of [initialize, submit, seal])
				await expect(write()).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.fetch).not.toHaveBeenCalled();
		});

		it("requires fresh owner/admin and secrets authority to read", async () => {
			mocks.author.mockRejectedValueOnce(new Error("demoted"));
			await expect(read()).rejects.toThrow("demoted");
			await expect(read("member")).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.fetch).not.toHaveBeenCalled();
		});

		it("looks up reads within the Work organization and stops at an expired lease", async () => {
			attempt.expiresAt = "2000-01-01T00:00:00.000Z";
			await expect(read()).rejects.toThrow("active admitted");
			expect(mocks.recordedAttempt).toHaveBeenCalledWith(expect.anything(), {
				orgId: work.orgId,
				workItemId: id,
				attemptId,
			});
			expect(mocks.fetch).not.toHaveBeenCalled();
		});

		it("checks repository head before asking the room to seal", async () => {
			mocks.hydrate.mockRejectedValueOnce(new Error("head changed"));
			await expect(seal()).rejects.toThrow("head changed");
			expect(mocks.fetch).not.toHaveBeenCalled();
		});

		it("rejects a seal from the wrong stream revision", async () => {
			mocks.fetch.mockResolvedValueOnce(
				Response.json({
					snapshot,
					contentDigest: await digest,
					sealed: true,
					seal: {
						position: { ...position, revision: 1 },
						contentDigest: await digest,
					},
				}),
			);
			await expect(seal()).rejects.toThrow(
				"exact requested stream position and digest",
			);
		});

		it("rejects a room snapshot with mismatched content digest", async () => {
			mocks.fetch.mockResolvedValueOnce(
				Response.json({ ...unsealed, contentDigest: "f".repeat(64) }),
			);
			await expect(read()).rejects.toThrow("digest");
		});
	});
});
