import { describe, expect, it, vi } from "vite-plus/test";
import { callRpc } from "./internal";

describe("callRpc", () => {
	it("does not retry writes unless the caller explicitly opts in", async () => {
		const fetchMock = vi.fn(async () =>
			Response.json(
				{ json: { message: "unavailable" } },
				{ status: 503, statusText: "Service Unavailable" },
			),
		);

		await expect(
			callRpc(
				"memory/learn",
				{ content: "fact" },
				{
					apiUrl: "https://api.tedix.dev",
					fetch: fetchMock as typeof fetch,
				},
			),
		).rejects.toMatchObject({
			name: "RpcCallError",
			path: "memory/learn",
			status: 503,
		});
		expect(fetchMock).toHaveBeenCalledOnce();
	});
});
