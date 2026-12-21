import { describe, expect, it, vi } from "vite-plus/test";
import { resolveDefaultCallableTedis } from "./aggregate-default-tedis";
import { withSelfTediSkills } from "./aggregate-self-tedi";
import { extractCallerIdentity } from "./mcp/caller-identity-headers";
import { resolveTediProfileAuth } from "./tedi-profile-auth";

const { get, listCallableBySlugs } = vi.hoisted(() => ({
	get: vi.fn(),
	listCallableBySlugs: vi.fn(),
}));
vi.mock("./lib/api-client", () => ({
	getApiClient: () => ({ tedis: { listCallableBySlugs } }),
	getTediProfileApiClient: () => ({ tedis: { get } }),
}));

const tedi = {
	id: "tedi-research",
	slug: "research",
	organizationId: "org-example",
	status: "active",
	runtimeState: "active",
};
const env = {
	API_SERVICE: {},
	MCP_URL: "https://mcp.example.test",
} as CloudflareEnv;
const entries = [{ slug: "peer" }];

describe("self skill namespace", () => {
	it("mounts self skills from the authentication read without another lookup, and drops them on pause or archive", async () => {
		get.mockReset();
		get.mockResolvedValueOnce(tedi);
		get.mockResolvedValueOnce({ ...tedi, status: "paused" });
		get.mockResolvedValueOnce({ ...tedi, runtimeState: "archived" });

		const mount = async () => {
			const profile = await resolveTediProfileAuth(env, tedi.id);
			if (profile.status !== "active")
				throw new Error("Unexpected auth refusal");
			const headers = new Headers({
				"x-tedix-auth-type": "tedi",
				"x-tedix-auth-tedi-id": tedi.id,
				"x-tedix-auth-org-id": tedi.organizationId,
			});
			if (profile.selfSkillTediSlug)
				headers.set(
					"x-tedix-auth-self-skill-tedi-slug",
					profile.selfSkillTediSlug,
				);
			return withSelfTediSkills({
				entries,
				caller: extractCallerIdentity(new Request(env.MCP_URL, { headers })),
				organizationId: tedi.organizationId,
			});
		};

		expect(await mount()).toEqual([
			...entries,
			{
				slug: tedi.slug,
				tediId: tedi.id,
				organizationId: tedi.organizationId,
				runtimeKind: "agent",
				selfSkillsOnly: true,
			},
		]);
		expect(await mount()).toBe(entries);
		expect(await mount()).toBe(entries);
		expect(get).toHaveBeenCalledTimes(3);
	});

	it("keeps configured mounts and refuses self skills outside the caller's aggregate", () => {
		const args = {
			entries,
			caller: {
				authType: "tedi" as const,
				tediId: tedi.id,
				organizationId: tedi.organizationId,
				selfSkillTediSlug: tedi.slug,
			},
			organizationId: tedi.organizationId,
		};
		for (const input of [
			{ ...args, entries: undefined },
			{ ...args, organizationId: "org-other" },
			{ ...args, entries: [{ slug: "configured", namespace: tedi.slug }] },
		])
			expect(withSelfTediSkills(input)).toBe(input.entries);
	});
});

it("looks up default mounts as the signed-in caller and rejects foreign or uncalled rows", async () => {
	const personal = {
		slug: "mira-lindqvist",
		id: "tedi-mira",
		organizationId: "org-example",
		scope: "personal" as const,
		runtimeKind: "agent" as const,
	};
	listCallableBySlugs.mockResolvedValueOnce({
		data: [
			{ ...personal, organizationId: "org-other" },
			{ ...personal, slug: "uncalled", id: "tedi-uncalled" },
		],
	});
	const defaultEntries = await resolveDefaultCallableTedis({
		entries,
		env,
		organizationId: personal.organizationId,
		caller: {
			authType: "oauth",
			userId: "user-other",
			organizationId: personal.organizationId,
		},
		calledNamespaces: new Set(["mira_lindqvist"]),
		tools: [],
		mcpConfig: null,
	});
	expect(listCallableBySlugs).toHaveBeenCalledWith(
		expect.objectContaining({ callerUserId: "user-other" }),
	);
	expect(defaultEntries).toEqual([]);
});
