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
	poll: vi.fn(),
	pollNative: vi.fn(),
}));
vi.mock("../services/provider-events/native-poll", () => ({
	pollNativeProviderEvents: mocks.pollNative,
}));
vi.mock("../services/provider-events/mcp-events", () => ({
	pollMcpEvents: mocks.poll,
	MCP_EVENTS_POLL_INTERVAL_MS: 60_000,
	MCP_EVENTS_RENEW_BEFORE_MS: 900_000,
}));
vi.mock("../rpc/orpc", () => ({ createContext: () => ({ db: {} }) }));
vi.mock("../rpc/routers/kernel/runtime-shared", () => ({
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
