import { afterEach, expect, it, vi } from "vite-plus/test";
import type { ApiClient } from "../lib/api-client";
import { getCachedOrgSkillDiscovery } from "./skill-discovery-cache";

const emptyPage = { entries: [], total: 0 };
function fixture() {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const markers = new Map<string, string>();
	const get = vi.fn(async (key: string) => {
		const value = markers.get(key);
		return value ? { text: async () => value } : null;
	});
	const put = vi.fn(async (key: string, value: string) => {
		markers.set(key, value);
	});
	const listByOrg = vi.fn(async () => emptyPage);
	const input = {
		orgId: crypto.randomUUID(),
		env: { AGGREGATE_CACHE: { get, put } } as unknown as CloudflareEnv,
		apiClient: { skills: { listByOrg } } as unknown as ApiClient,
	};
	return {
		input,
		listByOrg,
		get,
		markers,
		advance: (ms: number) => {
			now += ms;
		},
	};
}
afterEach(() => vi.restoreAllMocks());

it("coalesces concurrent discovery across requests, partitions organizations, and expires rows", async () => {
	const { input, listByOrg, advance } = fixture();
	await Promise.all(
		Array.from({ length: 20 }, () => getCachedOrgSkillDiscovery({ ...input })),
	);
	expect(listByOrg).toHaveBeenCalledTimes(1);
	expect(listByOrg).toHaveBeenCalledWith({
		visibility: "org",
		summary: true,
		excludeDrafts: true,
		limit: 200,
	});
	await getCachedOrgSkillDiscovery({ ...input, orgId: crypto.randomUUID() });
	expect(listByOrg).toHaveBeenCalledTimes(2);
	advance(60_001);
	await getCachedOrgSkillDiscovery(input);
	expect(listByOrg).toHaveBeenCalledTimes(3);
});
