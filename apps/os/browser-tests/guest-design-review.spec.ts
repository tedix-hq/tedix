import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";

const publicId = "FictionalDesignReview1";
const sessionToken = "fictional-guest-review-token";
const batch = {
	id: "00000000-0000-4000-8000-000000000042",
	title: "Trail map design review",
	cards: [
		{
			id: "map-key",
			title: "Map key",
			relevance: "Can you tell the walking and cycling routes apart?",
			url: "https://example.test/trail-map/key",
			evidence: [],
			checks: [],
		},
		{
			id: "trailhead",
			title: "Trailhead sign",
			relevance: "Check whether the start of the route is easy to spot.",
			url: "https://example.test/trail-map/trailhead",
			evidence: [],
			checks: [],
		},
	],
};
const opened = {
	access: "anyone_with_link",
	organization: null,
	share: {
		id: "00000000-0000-4000-8000-000000000043",
		publicId,
		resourceType: "gadget",
		effectiveRole: "viewer",
		role: "viewer",
		slug: "trail-map-design-review",
		sharedByName: "Mira Fictional",
	},
	resource: { type: "review", title: batch.title, batchId: batch.id },
	sessionToken,
};

const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const page = await browser.newPage({
				viewport: { width, height: 844 },
				hasTouch: width === 375,
			});
			try {
				let linkOpen = true;
				let feedback: object[] = [];
				await page.route("**/api/os-shared/**", async (route) => {
					const request = route.request();
					const path = new URL(request.url()).pathname;
					const payload = request.postDataJSON();
					assert(!request.headers().authorization);
					if (!linkOpen) return route.fulfill({ status: 404 });
					if (path.endsWith("/open")) {
						assert.equal(payload.id, publicId);
						return route.fulfill({ json: opened });
					}
					assert.equal(payload.sessionToken, sessionToken);
					if (path.endsWith("/session")) return route.fulfill({ json: opened });
					if (path.endsWith("/review/read"))
						return route.fulfill({ json: { batch, feedback, preview: false } });
					assert(path.endsWith("/review/comment"));
					assert.deepEqual(payload, {
						sessionToken,
						batchId: batch.id,
						cardId: "map-key",
						expectedRevision: 0,
						comment: "Use a dashed line for cycling routes.",
					});
					const saved = {
						cardId: payload.cardId,
						reviewerId: "guest",
						decision: "needs_checking",
						reason: payload.comment,
						editedReply: "",
						revision: 1,
						updatedAt: "2026-12-30T09:00:00.000Z",
					};
					feedback = [saved];
					return route.fulfill({ json: { feedback: saved } });
				});
				await page.goto(`${server.origin}/s/${publicId}`);
				await page.getByRole("heading", { name: batch.title }).waitFor();
				await page
					.getByText("Mira Fictional can read your comments.", { exact: false })
					.waitFor();
				assert.equal(await page.getByRole("textbox").count(), 2);
				const mapKey = page.getByRole("textbox", {
					name: "Comment on Map key",
				});
				await mapKey.fill("Use a dashed line for cycling routes.");
				await page
					.getByRole("button", { name: "Save comment" })
					.first()
					.click();
				await page.getByText("Comment saved.", { exact: true }).waitFor();
				await page.reload();
				await mapKey.waitFor();
				assert.equal(
					await mapKey.inputValue(),
					"Use a dashed line for cycling routes.",
				);
				assert.equal(
					await page
						.getByRole("textbox", { name: "Comment on Trailhead sign" })
						.inputValue(),
					"",
				);
				assert(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				);
				const evidenceDir = process.env.TEDIX_REVIEW_EVIDENCE_DIR;
				if (evidenceDir)
					await page.screenshot({
						path: join(evidenceDir, `guest-review-${width}.png`),
						fullPage: true,
					});
				linkOpen = false;
				await page
					.getByText("This link doesn't open for you", { exact: false })
					.waitFor();
				assert.equal(await page.getByRole("textbox").count(), 0);
			} finally {
				await page.context().close();
			}
		}
		console.log("Signed-out guest design review walked at 1280 px and 375 px.");
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
