import { beforeEach, describe, it, expect, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	due: vi.fn(),
	prune: vi.fn(),
	claim: vi.fn(),
	update: vi.fn(),
	credential: vi.fn(),
	renew: vi.fn(),
	queue: vi.fn(),
	dispatch: vi.fn(),
	failure: vi.fn(),
	pollNative: vi.fn(),
	pollMcp: vi.fn(),
	addDelivery: vi.fn(),
}));
vi.mock("../services/provider-events/native-poll", () => ({
	pollNativeProviderEvents: mocks.pollNative,
}));
vi.mock("../services/provider-events/mcp-events-poll", () => ({
	pollMcpEvents: mocks.pollMcp,
}));
vi.mock("../rpc/orpc", () => ({ createContext: () => ({ db: {} }) }));
vi.mock("../rpc/routers/kernel/internal-service-binding-context", () => ({
	buildInternalServiceBindingContext: (
		base: object,
		organizationId: string,
	) => ({ ...base, organizationId }),
}));
vi.mock("@tedix/db/queries/provider-events", () => ({
	pruneProviderEvents: mocks.prune,
	dueProviderEventSubscriptions: mocks.due,
	claimProviderEventSubscription: mocks.claim,
	updateProviderEventSubscription: mocks.update,
	addProviderEventDelivery: mocks.addDelivery,
}));
vi.mock("../services/provider-events/credentials", () => ({
	resolveProviderEventCredential: mocks.credential,
}));
vi.mock("../services/provider-events/subscriptions", () => ({
	renewSubscription: mocks.renew,
	RENEW_BEFORE_MS: 3_600_000,
}));
vi.mock("../services/provider-events/reconciliation", () => ({
	queueReconciliation: mocks.queue,
}));
vi.mock("../services/provider-events/deliveries", () => ({
	dispatchProviderEventDeliveries: mocks.dispatch,
}));
vi.mock(
	"../services/provider-events/subscription-failures",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../services/provider-events/subscription-failures")
		>()),
		recordSubscriptionFailure: mocks.failure,
	}),
);
import { maintainProviderEvents } from "./provider-events";
const row = {
	id: "sub",
	organizationId: "org",
	deliveryMode: "push",
	expiresAt: new Date(Date.now() + 1000).toISOString(),
	nextReconcileAt: "due",
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.prune.mockResolvedValue({ channels: 0, deliveries: 0 });
	mocks.due.mockResolvedValue([row]);
	mocks.claim.mockResolvedValue(true);
	mocks.credential.mockResolvedValue("vault");
	mocks.queue.mockResolvedValue(true);
	mocks.dispatch.mockResolvedValue(1);
});
describe("provider notification maintenance", () => {
	it("queues a compact wake-once check-in when tool arguments are 50 KB", async () => {
		mocks.due.mockResolvedValue([
			{
				...row,
				adapter: "mcp_events",
				deliveryMode: "poll",
				resourceKey: "job",
				wakeOnce: true,
				wakeConversationId: "conversation",
				createdAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
				eventArguments: { id: "job-123", details: "🚀".repeat(12_500) },
			},
		]);
		mocks.pollMcp.mockResolvedValue({ queued: 0, nextPollMs: 60_000 });
		mocks.addDelivery.mockResolvedValue([{ id: "check-in" }]);

		await maintainProviderEvents({} as CloudflareEnv);

		expect(mocks.addDelivery).toHaveBeenCalledOnce();
		const { notice } = mocks.addDelivery.mock.calls[0][1].payload;
		expect(new TextEncoder().encode(notice).byteLength).toBeLessThan(1_500);
		expect(notice).toContain('"id":"job-123"');
		expect(notice).toContain("🚀…) with your own tools");
		expect(notice).not.toContain("\uFFFD");
	});

	it("cannot create parallel renewal under a lost D1 claim", async () => {
		mocks.claim.mockResolvedValue(false);
		await maintainProviderEvents({} as CloudflareEnv);
		expect(mocks.renew).not.toHaveBeenCalled();
		expect(mocks.queue).not.toHaveBeenCalled();
	});

	it("continues maintenance when recording a subscription failure rejects", async () => {
		const nextRow = { ...row, id: "next-sub" };
		const processingError = new Error("credential lookup failed");
		mocks.due.mockResolvedValue([row, nextRow]);
		mocks.credential.mockRejectedValueOnce(processingError);
		mocks.failure.mockRejectedValueOnce(new Error("failure write failed"));

		await expect(
			maintainProviderEvents({} as CloudflareEnv),
		).resolves.toMatchObject({
			failed: 1,
			reconciled: 1,
			dispatched: 1,
		});
		expect(mocks.failure).toHaveBeenCalledWith(
			expect.anything(),
			row,
			processingError,
			expect.any(String),
		);
		expect(mocks.credential).toHaveBeenNthCalledWith(
			2,
			expect.anything(),
			nextRow,
		);
		expect(mocks.prune).toHaveBeenCalledOnce();
		expect(mocks.dispatch).toHaveBeenCalledOnce();
	});
});
