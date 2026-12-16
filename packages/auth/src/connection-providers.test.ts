import { afterEach, expect, it, vi } from "vite-plus/test";
import { createConnectionProviderWithId } from "./connection-providers.ts";

afterEach(() => vi.restoreAllMocks());

it("registers a provider with the trimmed logo URL when the logo fetch times out", async () => {
	const logoUrl = "https://assets.example.com/logo.png";
	const timeout = vi.spyOn(AbortSignal, "timeout");
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockImplementationOnce(
			(_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					const signal = init?.signal;
					signal?.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				}),
		)
		.mockResolvedValueOnce(Response.json({ app: { id: "mail" } }));

	await expect(
		createConnectionProviderWithId(
			"mail",
			{ name: "Mail", logo: ` ${logoUrl} ` },
			{
				DESCOPE_PROJECT_ID: "project",
				DESCOPE_MANAGEMENT_KEY: "test-key",
				DESCOPE_BASE_URL: "https://auth.example.com",
			},
		),
	).resolves.toEqual({ id: "mail" });

	expect(timeout).toHaveBeenCalledWith(5000);
	expect(fetchMock).toHaveBeenNthCalledWith(
		1,
		logoUrl,
		expect.objectContaining({ signal: expect.any(AbortSignal) }),
	);
	expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
		logo: logoUrl,
	});
}, 7000);
