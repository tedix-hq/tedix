import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ list: vi.fn(), save: vi.fn() }));
vi.mock("@tedix/db/queries/provider-connection-checks", () => ({
	listProviderConnections: mocks.list,
	saveProviderConnectionCheck: mocks.save,
}));
import { providerTestRecorder } from "./provider-test-result";

const connection = (target: string) => ({
	providerId: "key/openai",
	provider: { apiKey: { vendor: "openai", secretRef: "K" } },
	target,
});
beforeEach(() => vi.resetAllMocks());

it("stores a result only for the key that was tested", async () => {
	mocks.list.mockResolvedValueOnce([connection("old key")]);
	const record = await providerTestRecorder(
		{} as never,
		"org-1",
		"key/openai",
		() => true,
	);
	// The key is replaced while the test runs.
	mocks.list.mockResolvedValue([connection("new key")]);
	await record(true);
	expect(mocks.save).toHaveBeenCalledTimes(1);
	expect(mocks.save.mock.calls[0]![1].target).toBe("old key");

	const otherSettings = await providerTestRecorder(
		{} as never,
		"org-1",
		"key/openai",
		() => false,
	);
	await otherSettings(true);
	expect(mocks.save).toHaveBeenCalledTimes(1);
});
