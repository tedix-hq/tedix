import { createRouterClient } from "@orpc/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { aeoContractRouter } from "./aeo";

const scanUrl = "https://example.com/";
const client = createRouterClient(aeoContractRouter, {
	context: {
		authType: "user",
		db: {} as BaseContext["db"],
		env: {} as CloudflareEnv,
		headers: new Headers(),
		organizationId: "org-test",
		url: new URL("https://api.tedix.test/rpc/aeo"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-test",
			dct: "tenant-test",
			permissions: ["apps:read"],
			roles: [],
		},
	},
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("aeo.scanHostname", () => {
	it.each([
		["network failure", new TypeError("private DNS detail"), "BAD_GATEWAY"],
		[
			"timeout",
			new DOMException("private timeout detail", "TimeoutError"),
			"SERVICE_UNAVAILABLE",
		],
	])("maps a %s to a generic RPC error", async (_label, error, code) => {
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));

		await expect(client.scanHostname({ url: scanUrl })).rejects.toMatchObject({
			code,
			message: "Unable to scan the requested URL.",
		});
	});

	it("maps a 5xx from the requested page to BAD_GATEWAY", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) =>
				url === scanUrl
					? new Response("private upstream detail", { status: 503 })
					: new Response(null, { status: 404 }),
			),
		);

		await expect(client.scanHostname({ url: scanUrl })).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Unable to scan the requested URL.",
		});
	});

	it.each(["invalid URL", "https://127.0.0.1/"])(
		"rejects %s as BAD_REQUEST before fetching",
		async (url) => {
			const fetchMock = vi.fn();
			vi.stubGlobal("fetch", fetchMock);

			await expect(client.scanHostname({ url })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);
});
