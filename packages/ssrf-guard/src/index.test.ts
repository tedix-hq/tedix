import { describe, expect, it } from "vite-plus/test";
import { guardedFetch, SsrfBlockedError, validateUrl } from "./index";

describe("validateUrl", () => {
	it("blocks private, loopback and metadata addresses in every encoding, whatever the permissions", () => {
		for (const host of [
			"10.0.0.1",
			"172.16.0.1",
			"192.168.1.1",
			"127.0.0.1",
			"127.0.0.1.",
			"0.0.0.0",
			"100.64.0.1",
			"169.254.169.254",
			"2130706433",
			"0x7f000001",
			"0177.0.0.1",
			"0x7f.0.0.1",
			"127.1",
			"[::1]",
			"[0:0:0:0:0:0:0:0001]",
			"[fd00::1]",
			"[fe80::1]",
			"[::ffff:127.0.0.1]",
			"[::ffff:7f00:1]",
		]) {
			for (const options of [
				{},
				{ allowInternalHosts: true, allowTedixHosts: true },
			]) {
				expect(validateUrl(`https://${host}/`, options), host).toBe(
					"Cannot connect to private networks",
				);
			}
		}
	});

	it("blocks local-resolution and Tedix hostnames unless the caller allows them", () => {
		for (const host of [
			"localhost",
			"localhost.",
			"ｌｏｃａｌｈｏｓｔ。",
			"myservice.local",
			"metadata.google.internal",
			"api.tedix.dev",
			"dev-tunnel.tedix.tech",
		]) {
			expect(validateUrl(`https://${host}/`), host).not.toBeNull();
		}
		expect(
			validateUrl("https://localhost/", { allowTedixHosts: true }),
		).not.toBeNull();
	});

	it("rejects non-HTTPS protocols by default", () => {
		expect(validateUrl("http://example.com")).not.toBeNull();
		expect(validateUrl("file:///etc/passwd")).not.toBeNull();
	});
});

describe("guardedFetch", () => {
	function recordingFetch(responder: (url: string) => Response) {
		const calls: { url: string; init: RequestInit | undefined }[] = [];
		return {
			calls,
			fetchFn: async (url: string, init?: RequestInit) => {
				calls.push({ url, init });
				return responder(url);
			},
		};
	}

	const redirect = (location: string) =>
		new Response(null, { status: 302, headers: { Location: location } });

	it("never fetches a blocked URL", async () => {
		const { calls, fetchFn } = recordingFetch(() => new Response("ok"));
		await expect(
			guardedFetch("https://169.254.169.254/latest", {}, { fetchFn }),
		).rejects.toThrow(SsrfBlockedError);
		expect(calls).toHaveLength(0);
	});

	it("re-validates every redirect hop", async () => {
		for (const target of [
			"https://192.168.1.1/internal",
			"http://example.com/insecure",
		]) {
			const { calls, fetchFn } = recordingFetch((url) =>
				url === "https://example.com/start"
					? redirect(target)
					: new Response("ok"),
			);
			await expect(
				guardedFetch("https://example.com/start", {}, { fetchFn }),
			).rejects.toThrow(SsrfBlockedError);
			expect(calls).toHaveLength(1);
		}
	});

	it("strips Authorization and Cookie on a cross-origin redirect", async () => {
		const { calls, fetchFn } = recordingFetch((url) =>
			url === "https://example.com/a"
				? redirect("https://other.example.net/b")
				: new Response("done"),
		);
		await guardedFetch(
			"https://example.com/a",
			{ headers: { Authorization: "Bearer secret", Cookie: "session=1" } },
			{ fetchFn },
		);
		const forwarded = new Headers(calls[1]?.init?.headers);
		expect(forwarded.get("Authorization")).toBeNull();
		expect(forwarded.get("Cookie")).toBeNull();
	});
});
