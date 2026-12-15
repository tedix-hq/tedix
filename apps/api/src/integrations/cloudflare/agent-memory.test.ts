import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	deleteCanonicalMemoryProjection,
	projectCanonicalMemory,
	reconcileCanonicalMemoryProjection,
} from "./agent-memory";

const FACT_A = "11111111-1111-4111-8111-111111111111";
const receipt = {
	organizationId: "org-1",
	surface: "agent_memory_index",
	model: "cloudflare/agent-memory",
	payer: "tedix",
	executionId: "execution-1",
	billingReservationId: "reservation-1",
	ownKey: null,
};
const mocks = vi.hoisted(() => ({
	admission: vi.fn(),
	settle: vi.fn(async () => undefined),
}));
vi.mock("../../services/managed-agent-memory-admission", () => ({
	admitManagedAgentMemoryInference: mocks.admission,
	settleManagedAgentMemoryInference: mocks.settle,
}));

function namespace() {
	const profiles = new Map<string, AgentMemoryProfile>();
	const getProfile = vi.fn(async (name: string) => {
		let profile = profiles.get(name);
		if (!profile) {
			profile = {
				deleteSession: vi.fn(async () => undefined),
				remember: vi.fn(async ({ content, sessionId }) => ({
					id: "memory",
					type: "fact",
					summary: content,
					content,
					sessionId: sessionId ?? null,
					createdAt: new Date(0),
					updatedAt: new Date(0),
				})),
			} as unknown as AgentMemoryProfile;
			profiles.set(name, profile);
		}
		return profile;
	});
	return {
		binding: { getProfile } as unknown as AgentMemoryNamespace,
		getProfile,
		profiles,
	};
}

beforeEach(() => {
	mocks.admission.mockReset().mockResolvedValue(receipt);
	mocks.settle.mockClear();
});

describe("Agent Memory canonical projection", () => {
	it("projects on the admitted managed route and attributes its payer", async () => {
		const mock = namespace();
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			await projectCanonicalMemory(mock.binding, "org-org-1", {
				orgId: "org-1",
				factId: FACT_A,
				content: "A governed fact",
				factType: "fact",
				confidence: 0.9,
			});
			expect(mocks.admission).toHaveBeenCalledWith("org-1", expect.any(Number));
			expect(mocks.settle).toHaveBeenCalledWith(
				receipt,
				expect.objectContaining({ sent: true }),
			);
			expect(mock.getProfile).toHaveBeenCalledWith("org-org-1");
			expect(mock.profiles.get("org-org-1")?.remember).toHaveBeenCalled();
			expect(log).toHaveBeenCalledWith(
				"[agent-memory.projection] complete",
				expect.objectContaining({
					organizationId: "org-1",
					provider: "workers-ai",
					payer: "tedix",
					executionId: "execution-1",
					billingReservationId: "reservation-1",
				}),
			);
		} finally {
			log.mockRestore();
		}
	});

	it("skips indexing when the managed route is barred", async () => {
		mocks.admission.mockResolvedValue(null);
		const mock = namespace();
		const log = vi.spyOn(console, "info").mockImplementation(() => {});
		try {
			await projectCanonicalMemory(mock.binding, "org-org-1", {
				orgId: "org-1",
				factId: FACT_A,
				content: "A governed fact",
				factType: "fact",
				confidence: 0.9,
			});
			expect(mock.getProfile).not.toHaveBeenCalled();
			expect(mocks.settle).not.toHaveBeenCalled();
			expect(log).toHaveBeenCalledWith(
				"[agent-memory.projection] skipped",
				expect.objectContaining({ reason: "inference_not_admitted" }),
			);
		} finally {
			log.mockRestore();
		}
	});

	it("deletes a canonical fact session from every selected profile", async () => {
		const mock = namespace();
		await deleteCanonicalMemoryProjection(
			mock.binding,
			["org-org-1", "org-org-1-tedi-tedi-1"],
			FACT_A,
			"org-1",
		);
		for (const profile of mock.profiles.values()) {
			expect(profile.deleteSession).toHaveBeenCalledWith(`fact:${FACT_A}`);
		}
	});

	it("reconciles blocked D1 lifecycle state by deleting instead of remembering", async () => {
		const mock = namespace();
		await reconcileCanonicalMemoryProjection(mock.binding, {
			factId: FACT_A,
			orgId: "org-1",
			memoryScope: "org",
			usePolicy: "do_not_inject_automatically",
			reviewStatus: "restricted",
			content: "Must not be projected",
			factType: "knowledge",
			confidence: 0.9,
		});
		const profile = mock.profiles.get("org-org-1")!;
		expect(profile.deleteSession).toHaveBeenCalledWith(`fact:${FACT_A}`);
		expect(profile.remember).not.toHaveBeenCalled();
	});
});

describe("Agent Memory diagnostics", () => {
	it("reports a failed remember stage without logging fact content", async () => {
		const mock = namespace();
		const profile = await mock.getProfile("org-org-1");
		vi.mocked(profile.remember).mockRejectedValue(
			new Error("private memory content", {
				cause: new TypeError("provider unavailable"),
			}),
		);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(
				projectCanonicalMemory(mock.binding, "org-org-1", {
					orgId: "org-1",
					factId: FACT_A,
					content: "private memory content",
					factType: "fact",
					confidence: 0.9,
				}),
			).rejects.toThrow("private memory content");
			expect(log).toHaveBeenCalledWith(
				expect.objectContaining({
					component: "api.agent-memory",
					operation: "projection",
					stage: "remember",
					totalMs: expect.any(Number),
					exception: { type: "Error", cause: { type: "TypeError" } },
				}),
			);
			expect(JSON.stringify(log.mock.calls)).not.toMatch(
				/private memory content|provider unavailable|org-org-1|11111111/,
			);
		} finally {
			log.mockRestore();
		}
	});
});
