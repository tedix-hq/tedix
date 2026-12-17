import { afterEach, expect, it, vi } from "vite-plus/test";
import { createConnectionProviderWithId } from "./connection-providers.ts";

const env = {
	DESCOPE_PROJECT_ID: "project",
	DESCOPE_MANAGEMENT_KEY: "test-key",
	DESCOPE_BASE_URL: "https://auth.example.com",
};
const publicLogoUrl = "https://assets.example.com/logo.png";

afterEach(() => vi.restoreAllMocks());

it("registers a provider with the trimmed logo URL when the logo fetch times out", async () => {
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
			{ name: "Mail", logo: ` ${publicLogoUrl} ` },
			env,
		),
	).resolves.toEqual({ id: "mail" });

	expect(timeout).toHaveBeenCalledWith(5000);
	expect(fetchMock).toHaveBeenNthCalledWith(
		1,
		publicLogoUrl,
		expect.objectContaining({ signal: expect.any(AbortSignal) }),
	);
	expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
		logo: publicLogoUrl,
	});
}, 7000);

it.each(["https://10.0.0.1/logo.png", "https://127.0.0.1/logo.png"])(
	"does not fetch a logo at %s",
	async (logo) => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ app: { id: "mail" } }));

		await createConnectionProviderWithId("mail", { name: "Mail", logo }, env);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining(`${env.DESCOPE_BASE_URL}/`),
			expect.objectContaining({ method: "POST" }),
		);
	},
);

it("does not follow a logo redirect to loopback", async () => {
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.redirect("https://127.0.0.1/logo.png"))
		.mockResolvedValue(Response.json({ app: { id: "mail" } }));

	await createConnectionProviderWithId(
		"mail",
		{ name: "Mail", logo: publicLogoUrl },
		env,
	);

	expect(fetchMock).toHaveBeenCalledTimes(2);
	expect(fetchMock).toHaveBeenNthCalledWith(
		1,
		publicLogoUrl,
		expect.objectContaining({ redirect: "manual" }),
	);
	expect(fetchMock).toHaveBeenNthCalledWith(
		2,
		expect.stringContaining(`${env.DESCOPE_BASE_URL}/`),
		expect.objectContaining({ method: "POST" }),
	);
});

it.each([true, false])(
	"caps a streamed logo without content-length (oversized: %s)",
	async (oversized) => {
		const chunk = new Uint8Array(128 * 1024).fill(65);
		const chunks = [chunk, chunk];
		if (oversized) chunks.push(new Uint8Array(1), chunk);
		const cancel = vi.fn();
		let chunksRead = 0;
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					const next = chunks[chunksRead];
					if (!next) {
						controller.close();
						return;
					}
					controller.enqueue(next);
					chunksRead += 1;
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		const logoResponse = new Response(stream, {
			headers: { "content-type": "image/png" },
		});
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(logoResponse)
			.mockResolvedValueOnce(Response.json({ app: { id: "mail" } }));

		await createConnectionProviderWithId(
			"mail",
			{ name: "Mail", logo: publicLogoUrl },
			env,
		);

		const sent = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
		if (oversized) {
			expect(sent.logo).toBe(publicLogoUrl);
			expect(cancel).toHaveBeenCalledOnce();
			expect(chunksRead).toBe(3);
		} else {
			expect(sent.logo).toBe(
				`data:image/png;base64,${btoa("A".repeat(256 * 1024))}`,
			);
		}
	},
);
