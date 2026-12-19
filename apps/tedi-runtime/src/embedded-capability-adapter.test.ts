import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const callRpc = vi.hoisted(() => vi.fn());
vi.mock("@tedix/api-client/internal", () => ({
	callRpc,
	serviceBindingFetch: () => fetch,
}));
vi.mock("./worker-auth", () => ({
	authenticateEmbeddedCapability: async () => ({
		claims: {
			sub: "u",
			hostUserId: "host-user",
			hostOrganizationLabel: "Acme",
		},
	}),
}));

import { createEmbeddedCapabilityAdapter } from "./embedded-capability-adapter";
import type { ResolvedTedi } from "./isolate-health";

const workspace = (id: string, name: string) => ({
	id,
	name,
	status: "active",
});

describe("embedded pin", () => {
	beforeEach(() => callRpc.mockReset());

	it("finds the Operations workspace beyond the first page instead of creating another", async () => {
		const target = workspace("ws-ops", "Acme Operations");
		callRpc.mockImplementation(async (...args: unknown[]) => {
			const [path, input] = args as [string, { offset?: number }];
			if (path === "osWorkspaces/workspaces/list") {
				return input.offset === 0
					? {
							items: Array.from({ length: 200 }, (_, i) =>
								workspace(`ws-${i}`, `Acme Operations ${i}`),
							),
							truncated: true,
						}
					: { items: [target], truncated: false };
			}
			if (path === "osWorkspaces/outputs/create") {
				return { output: { id: "out-1", title: "brief" } };
			}
			return undefined;
		});
		const adapter = createEmbeddedCapabilityAdapter(
			new Request("https://tedi.example/embed"),
			{ API_SERVICE: {} } as unknown as Cloudflare.Env,
			{ id: "tedi-1", orgId: "org-1", slug: "acme" } as ResolvedTedi,
		);

		const result = await adapter.pin(
			"token",
			"Summary",
			{ pathname: "/home" },
			new AbortController().signal,
		);

		expect(result).toMatchObject({ workspace: target });
		expect(
			callRpc.mock.calls.filter(([path]) => path).map(([path]) => path),
		).toEqual([
			"osWorkspaces/workspaces/list",
			"osWorkspaces/workspaces/list",
			"osWorkspaces/outputs/create",
		]);
	});
});
