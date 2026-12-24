import { describe, expect, it } from "vite-plus/test";
import {
	resolveWorkspaceRouteAccess,
	type WorkspaceRouteCaller,
} from "./workspace-route-access";

const base: WorkspaceRouteCaller = {
	organizationId: "org-1",
	workspaceId: "ws-1",
	authType: "tedi",
	tediId: "tedi-1",
	userId: null,
	bearerToken: null,
	scopes: ["mcp:apps.read"],
};

function lookup(status: number) {
	const seen: Record<string, string>[] = [];
	return {
		seen,
		fn: async (headers: Record<string, string>) => {
			seen.push(headers);
			return status;
		},
	};
}

describe("resolveWorkspaceRouteAccess", () => {
	it("denies a tedi a workspace the API hides, without forwarding its bearer token", async () => {
		const api = lookup(404);
		expect(
			await resolveWorkspaceRouteAccess(api.fn, {
				...base,
				bearerToken: "machine-token",
			}),
		).toBe("deny");
		expect(api.seen).toEqual([
			{
				"X-Tedix-Org-Id": "org-1",
				"X-Tedix-Tedi-Scopes": "apps:read",
				"X-Tedix-Tedi-Id": "tedi-1",
			},
		]);
	});

	it("cannot borrow an inferred tedi or app service identity for a machine caller", async () => {
		const api = lookup(200);
		expect(
			await resolveWorkspaceRouteAccess(api.fn, {
				...base,
				authType: "external_agent",
				userId: "owner",
				bearerToken: "machine-token",
			}),
		).toBe("deny");
		expect(api.seen).toEqual([]);
	});
});
