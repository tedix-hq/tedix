import { beforeEach, expect, it, vi } from "vite-plus/test";
import { rankDiscoveryCandidates } from "./jev-discovery";

const mocks = vi.hoisted(() => ({ organization: vi.fn(), judge: vi.fn() }));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.organization,
}));
vi.mock("../../../services/jev-judgment", () => ({
	executeJevJudgment: mocks.judge,
	JevUsagePersistenceError: class extends Error {},
}));

const candidates = [
	{
		id: "gmail.search",
		kind: "tool" as const,
		description: "Search Gmail messages",
	},
	{
		id: "calendar.events",
		kind: "tool" as const,
		description: "List calendar events",
	},
];
const input = { query: "Find an email about the meeting", candidates };
function context(organizationId = "org") {
	return {
		headers: new Headers({ "X-Tedix-Org-Id": organizationId }),
		db: {},
		env: {},
	} as never;
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.organization.mockResolvedValue({ id: "org", metadata: {} });
});

it("uses the priced Clef Flash model by default for discovery ranking", async () => {
	mocks.judge.mockResolvedValue({
		answers: {
			which: {
				type: "choice",
				choice: "c1",
				probabilities: { c0: 0.1, c1: 0.9 },
				confidence: 0.9,
			},
			fits0: { type: "noul", noul: 0.1 },
			fits1: { type: "noul", noul: 0.9 },
		},
	});

	expect((await rankDiscoveryCandidates(context(), input)).rankedIds).toEqual([
		"calendar.events",
		"gmail.search",
	]);
	expect(mocks.judge).toHaveBeenCalledWith(
		expect.objectContaining({
			model: "@cf/cloudflare/clef-flash",
			transport: "cloudflare",
		}),
	);
});

it("does not dispatch without a canonical tenant organization", async () => {
	await expect(
		rankDiscoveryCandidates(context("system"), input),
	).rejects.toThrow();
	mocks.organization.mockResolvedValue(null);
	await expect(rankDiscoveryCandidates(context(), input)).rejects.toThrow();
	expect(mocks.judge).not.toHaveBeenCalled();
});

it("respects an explicit tenant-wide Jev denial", async () => {
	mocks.organization.mockResolvedValue({
		id: "org",
		metadata: { jev: { enabled: false } },
	});
	const result = await rankDiscoveryCandidates(context(), input);
	expect(result.rankedIds).toBeNull();
	expect(result.usagePersistence).toBe("not_dispatched");
	expect(mocks.judge).not.toHaveBeenCalled();
});
