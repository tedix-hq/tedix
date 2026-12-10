import { describe, expect, it } from "vite-plus/test";
import { streamArtifactObject } from "./artifact-serve";
import {
	signArtifactReleaseUrl,
	verifyArtifactReleaseToken,
} from "./artifact-url";

const SECRET = "test-master-secret-0123456789";
const TEDI = "5eed0024";
const ART = "run-7:artifact:deliverable:report.md";

describe("reviewed artifact release v2 tokens", () => {
	const nowMs = 1_900_000_000_000;
	const contentDigest = "a".repeat(64);
	const approvalId = "review-7";
	const input = {
		baseUrl: "https://artifacts.tedix.dev",
		secret: SECRET,
		tediId: TEDI,
		artifactId: ART,
		approvalId,
		contentDigest,
		nowMs,
		ttlSeconds: 60,
	};
	async function signedToken() {
		const signed = await signArtifactReleaseUrl(input);
		const url = new URL(signed.url);
		return {
			...input,
			exp: Number(url.searchParams.get("exp")),
			sig: url.searchParams.get("sig") ?? "",
		};
	}

	it("verifies a freshly signed token", async () => {
		expect(await verifyArtifactReleaseToken(await signedToken())).toBe(true);
	});

	it.each([
		["tedi", { tediId: "another-tedi" }],
		["child artifact", { artifactId: "original-artifact" }],
		["approval", { approvalId: "later-reapproval" }],
		["digest", { contentDigest: "b".repeat(64) }],
		["expiry", { exp: nowMs / 1000 + 61 }],
		["secret", { secret: "wrong-secret" }],
		["signature", { sig: "malformed" }],
	] as const)("rejects substitution of %s", async (_label, change) => {
		expect(
			await verifyArtifactReleaseToken({ ...(await signedToken()), ...change }),
		).toBe(false);
	});

	it("expires at its boundary and rejects non-finite or fractional expiry", async () => {
		const token = await signedToken();
		expect(
			await verifyArtifactReleaseToken({ ...token, nowMs: token.exp * 1000 }),
		).toBe(false);
		for (const exp of [NaN, Infinity, -Infinity, token.exp + 0.5]) {
			expect(await verifyArtifactReleaseToken({ ...token, exp })).toBe(false);
		}
	});

	it("cannot collide adjacent fields by moving a delimiter between them", async () => {
		const signed = new URL(
			(
				await signArtifactReleaseUrl({
					...input,
					tediId: "owner|child",
					artifactId: "revision",
				})
			).url,
		);
		expect(
			await verifyArtifactReleaseToken({
				...(await signedToken()),
				tediId: "owner",
				artifactId: "child|revision",
				exp: Number(signed.searchParams.get("exp")),
				sig: signed.searchParams.get("sig") ?? "",
			}),
		).toBe(false);
	});
});

describe("streamArtifactObject", () => {
	const body = "<h1>Weekly Trend Report</h1>";
	function fakeBucket() {
		return {
			get: async () => ({ body, size: body.length }),
		} as unknown as R2Bucket;
	}

	it("sandboxes every scriptable type, not just text/html", async () => {
		const env = { TEDI_R2_BUCKET: fakeBucket() };
		for (const mimeType of [
			"image/svg+xml",
			"application/xhtml+xml",
			"text/xml; charset=utf-8",
			"application/xml",
			"application/x-totally-unknown",
		]) {
			const res = await streamArtifactObject(
				env,
				{ uri: "r2://test-tedi-artifacts/x/evil", mimeType },
				null,
			);
			expect(
				res.headers.get("Content-Security-Policy"),
				`${mimeType} must be sandboxed`,
			).toContain("sandbox");
		}
	});
});
