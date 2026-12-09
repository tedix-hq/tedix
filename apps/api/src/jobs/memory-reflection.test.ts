import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	tedis: vi.fn(),
	orgs: vi.fn(),
	search: vi.fn(),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/organizations", () => ({
	listOrganizations: mocks.orgs,
}));
vi.mock("@tedix/db/queries/memory-graph/hybrid-recall", () => ({
	backfillFactSearch: mocks.search,
}));
vi.mock("@tedix/db/queries/tedi-memory", () => ({
	listRecentlyActiveTedis: mocks.tedis,
}));
import { dispatchTediMemoryReflection } from "./tedi-memory-reflection";
beforeEach(() => {
	vi.clearAllMocks();
	mocks.orgs.mockResolvedValue([
		{ id: "fictional-one" },
		{ id: "fictional-two" },
		{ id: "fictional-three" },
	]);
	mocks.search.mockResolvedValue(0);
});
function environment() {
	const create = vi.fn().mockResolvedValue({ id: "fictional-workflow" });
	return {
		env: {
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			DB: {},
			MEMORY_REFLECTION_WORKFLOW: { create },
		} as unknown as CloudflareEnv,
		create,
	};
}
it("runs daily enrichment once within memory dispatch even when the conversation read fails", async () => {
	const { env, create } = environment();
	Object.assign(env, {
		TEDI_SERVICE: {},
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
	});
	mocks.tedis.mockRejectedValue(new Error("fixture conversation read failed"));
	await expect(
		dispatchTediMemoryReflection(
			env,
			Date.UTC(2026, 10, 25, 4, 10, 11),
			"daily",
		),
	).rejects.toMatchObject({
		counts: { conversationReflectionFailed: 1, organizationsDispatched: 3 },
	});
	expect(create).toHaveBeenCalledTimes(3);
	mocks.tedis.mockResolvedValue([]);
	await dispatchTediMemoryReflection(
		env,
		Date.UTC(2026, 10, 25, 4, 20),
		"later",
	);
	expect(create).toHaveBeenCalledTimes(3);
});
