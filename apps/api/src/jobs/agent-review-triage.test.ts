import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	list: vi.fn(),
	claim: vi.fn(),
	notice: vi.fn(),
	wake: vi.fn(),
	purge: vi.fn(),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/projects/crud", () => ({
	getProjectById: mocks.project,
}));
vi.mock("@tedix/db/queries/work-items/agent-review-intake", () => ({
	purgeExpiredAgentReviews: mocks.purge,
}));
vi.mock("@tedix/db/queries/work-items/agent-review-triage", () => ({
	listAgentReviewsForTriage: mocks.list,
	claimAgentReviewRetry: mocks.claim,
	recordAgentReviewTriageNotice: mocks.notice,
}));
vi.mock("../services/agent-review", () => ({ wakeAgentReview: mocks.wake }));
import { sweepAgentReviewTriage } from "./agent-review-triage";
const now = Date.parse("2026-10-20T12:00:00Z");
const env = { AGENT_REVIEW_PROJECT_ID: "reviews" } as CloudflareEnv;
const project = {
	id: "reviews",
	orgId: "fictional-org",
	status: "active",
	leadTediId: "triager",
	objectiveId: "objective",
	metadata: {
		agentReviewEnabled: true,
		agentReviewTriage: { enabled: true, tediId: "triager" },
	},
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.project.mockResolvedValue(project);
	mocks.list.mockResolvedValue([]);
	mocks.claim.mockResolvedValue(true);
	mocks.purge.mockResolvedValue(0);
});
it("fails closed unless a dedicated triager is explicitly configured", async () => {
	mocks.project.mockResolvedValue({
		...project,
		metadata: { agentReviewEnabled: true },
	});
	await sweepAgentReviewTriage(env, now);
	expect(mocks.wake).not.toHaveBeenCalled();
	expect(mocks.list).not.toHaveBeenCalled();
});
it("does not dispatch when another tick already claimed the attempt", async () => {
	mocks.list.mockResolvedValue([{ id: "review", retries: 1 }]);
	mocks.claim.mockResolvedValue(false);
	await sweepAgentReviewTriage(env, now);
	expect(mocks.wake).not.toHaveBeenCalled();
});
