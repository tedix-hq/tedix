import { describe, expect, it } from "vite-plus/test";
import {
	extractMediaBase64,
	signMediaUrl,
	verifyMediaToken,
} from "./skill-media-url";

const HELLO_B64 = "SGVsbG8=";

function artifact(stepReturn: unknown): string {
	return JSON.stringify({ value: stepReturn, durationMs: 12 });
}

it.each(["", 123])(
	"falls back to audio when imageBase64 is %j",
	(imageBase64) => {
		expect(
			extractMediaBase64(
				artifact({ imageBase64, audioBase64: "AAA=", mimeType: "audio/mpeg" }),
			),
		).toEqual({ base64: "AAA=", mimeType: "audio/mpeg" });
	},
);

it("rejects a mimeType containing header-breaking characters", () => {
	for (const mimeType of [
		"image/png\nSet-Cookie: session=evil",
		"image/png\r\nSet-Cookie: session=evil",
		"image/\tpng",
		"image/\x00png",
		"image/png ",
	]) {
		expect(
			extractMediaBase64(artifact({ imageBase64: HELLO_B64, mimeType })),
		).toBeNull();
	}
});

describe("media URL signing", () => {
	const SECRET = "test-master-secret-do-not-use-in-prod";
	const sign = (extra: { ttlSeconds?: number; downloadName?: string } = {}) =>
		signMediaUrl({
			baseUrl: "https://api.tedix.dev",
			secret: SECRET,
			runId: "run-1",
			path: "outputs/generate-image.json",
			nowMs: 1_000_000,
			...extra,
		});
	const parts = (url: string) => {
		const u = new URL(url);
		return {
			secret: SECRET,
			runId: "run-1",
			path: "outputs/generate-image.json",
			exp: Number(u.searchParams.get("exp")),
			sig: u.searchParams.get("sig") ?? "",
			nowMs: 1_000_000,
		};
	};

	it("rejects a swapped path under the same token", async () => {
		const common = parts((await sign()).url);
		expect(await verifyMediaToken(common)).toBe(true);
		expect(
			await verifyMediaToken({
				...common,
				path: "outputs/other-artifact.json",
			}),
		).toBe(false);
	});

	it("rejects an expired token", async () => {
		const common = parts((await sign({ ttlSeconds: 60 })).url);
		expect(
			await verifyMediaToken({ ...common, nowMs: 1_000_000 + 61_000 }),
		).toBe(false);
	});

	it("binds an attachment filename into the signed token", async () => {
		const common = parts(
			(await sign({ downloadName: "team-calendar.ics" })).url,
		);
		expect(
			await verifyMediaToken({ ...common, downloadName: "team-calendar.ics" }),
		).toBe(true);
		expect(
			await verifyMediaToken({ ...common, downloadName: "renamed.ics" }),
		).toBe(false);
	});

	it("rejects unsafe attachment filenames before signing", async () => {
		await expect(
			sign({ downloadName: 'calendar.ics"\r\nSet-Cookie: stolen=1' }),
		).rejects.toThrow("Invalid signed media download name");
	});
});
