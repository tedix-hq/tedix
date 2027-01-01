import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium, type Locator } from "playwright";
import { WORKSPACE_REVENUE } from "../dev/local-fixtures/core";
import { installFixtureEditor } from "./doc-editor-tabs";
import { startFixtureServer } from "./fixture-server";

const original = [
	"Service starts on 1 March.",
	"Support is available on weekdays.",
	"Reports are delivered monthly.",
	"Paper is included.",
	"Repair visits take place within three days.",
	"Payment is due within 30 days.",
	"Cancellation requires 60 days’ notice.",
	"€1,250",
];
const returned = [
	"Service starts on 1 April.",
	"Support is available every day.",
	"Reports are delivered weekly.",
	"Paper and toner are included.",
	"Repair visits take place within two days.",
	"Payment is due within 14 days.",
	"Cancellation requires 15 days’ notice.",
	"€1,850",
];
const document = (values: string[]) => ({
	kind: "document",
	blocks: [
		{ type: "heading", level: 1, text: "Sample print agreement" },
		...values.slice(0, -1).map((text) => ({ type: "paragraph", text })),
		{
			type: "table",
			headers: ["Item", "Fee"],
			rows: [["Setup", values.at(-1)]],
			align: ["left", "left"],
		},
	],
});
const question = "Can you confirm the proposed setup fee?";

const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const phone = width === 375;
			const page = await browser.newPage({
				viewport: { width, height: 860 },
				hasTouch: phone,
				isMobile: phone,
				colorScheme: phone ? "dark" : "light",
				reducedMotion: "reduce",
			});
			await page.route(/^https?:/, (route) =>
				new URL(route.request().url()).origin === server.origin
					? route.continue()
					: route.abort(),
			);
			const activate = (target: Locator) =>
				phone ? target.tap() : target.click();
			const rpc = async (method: string, input: unknown) => {
				const response = await page.request.post(
					`${server.origin}/api/rpc/${method}`,
					{ data: { json: input } },
				);
				assert(response.ok(), `${method}: ${await response.text()}`);
				return (await response.json()).json;
			};
			const { output, revision: proposed } = await rpc(
				"osWorkspaces/outputs/create",
				{
					workspaceId: WORKSPACE_REVENUE,
					kind: "document",
					title: "Sample print agreement",
					content: document(returned),
				},
			);
			const outputId: string = output.id;
			const { revision: base } = await rpc("osWorkspaces/outputs/revise", {
				outputId,
				expectedRevisionId: proposed.id,
				content: document(original),
			});
			await installFixtureEditor(rpc, WORKSPACE_REVENUE, outputId, "document");
			const path = `/workspace/${WORKSPACE_REVENUE}?pane=workpiece&workpiece=output%3A${outputId}`;
			const version = async (revision: number, count: number) => {
				await activate(
					page.getByRole("button", { name: "Version history", exact: true }),
				);
				const history = page.getByRole("dialog", { name: "Version history" });
				await activate(
					history.getByRole("button", {
						name: new RegExp(`You · ${count} versions`),
					}),
				);
				await activate(
					history.getByRole("button", {
						name: `View version ${revision}`,
						exact: true,
					}),
				);
				return page.getByRole("dialog", {
					name: `Version ${revision}`,
					exact: true,
				});
			};
			await page.goto(server.origin + path, { waitUntil: "domcontentloaded" });
			const earlier = await version(proposed.revision, 2);
			await activate(earlier.getByRole("button", { name: "Review changes" }));
			const review = earlier.getByRole("region", {
				name: "Review document changes",
			});
			const part = (number: number) =>
				review.getByRole("listitem", { name: `Part ${number}`, exact: true });
			assert.equal(
				await review.getByRole("listitem", { name: /^Part \d+$/ }).count(),
				8,
			);
			for (let number = 1; number <= 5; number++)
				await activate(
					part(number).getByRole("button", { name: "Accept", exact: true }),
				);
			const refuse = async (number: number, reason: string) => {
				await activate(
					part(number).getByRole("button", { name: "Refuse", exact: true }),
				);
				assert(
					await part(number)
						.getByRole("button", { name: "Record refusal" })
						.isDisabled(),
				);
				await part(number).getByRole("textbox").fill(reason);
				await activate(
					part(number).getByRole("button", { name: "Record refusal" }),
				);
			};
			await refuse(6, "Our payment cycle needs 30 days.");
			await refuse(7, "Keep the agreed notice period.");
			await part(8).getByText("€1,250", { exact: true }).waitFor();
			await part(8).getByText("€1,850", { exact: true }).waitFor();
			assert(
				await review
					.getByRole("button", { name: "Save reviewed version" })
					.isDisabled(),
			);
			await activate(part(8).getByRole("button", { name: "Ask a teammate" }));
			const picker = part(8).getByLabel("Choose a teammate", { exact: true });
			await activate(picker);
			await activate(page.getByRole("option", { name: "Alex", exact: true }));
			await part(8)
				.getByRole("textbox", { name: "Question about part 8" })
				.fill(question);
			await activate(part(8).getByRole("button", { name: "Send question" }));
			const outstanding = review.getByRole("region", {
				name: "Outstanding questions",
			});
			await outstanding.getByText("Setup | €1,250", { exact: false }).waitFor();
			const evidenceDir = process.env.TEDIX_COMPARISON_EVIDENCE_DIR;
			if (evidenceDir) {
				await outstanding.scrollIntoViewIfNeeded();
				await page.screenshot({
					path: join(evidenceDir, `agreement-outstanding-${width}.png`),
				});
			}
			assert.equal(await part(8).count(), 0);
			const questionLink = await outstanding
				.getByRole("link", { name: "Part 8: Question for Alex" })
				.getAttribute("href");
			assert(questionLink);
			const { request } = await rpc("workInteractions/get", {
				requestId: questionLink.split("/").at(-1),
			});
			assert.equal(request.requestedFromId, "demo-alex");
			assert.equal(request.state, "open");
			assert.equal(request.subject, question);
			assert.deepEqual(request.metadata.documentComparison, {
				outputId,
				base: base.revision,
				earlier: proposed.revision,
				part: 8,
			});
			assert.equal(
				(await rpc("osWorkspaces/outputs/get", { outputId })).currentRevision
					.id,
				base.id,
			);
			await activate(
				review.getByRole("button", { name: "Save reviewed version" }),
			);
			const result = earlier.getByRole("region", {
				name: "Saved comparison review",
			});
			await result.getByText("Version 3 · 8 of 8 changes recorded.").waitFor();
			const box = await earlier.boundingBox();
			assert(box && box.x >= 0 && box.x + box.width <= width);
			assert(await result.evaluate((el) => el.scrollWidth <= el.clientWidth));
			const { currentRevision } = await rpc("osWorkspaces/outputs/get", {
				outputId,
			});
			assert.equal(currentRevision.revision, 3);
			assert.deepEqual(currentRevision.content.blocks, [
				...proposed.content.blocks.slice(0, 6),
				...base.content.blocks.slice(6),
			]);
			assert.deepEqual(currentRevision.note.split("\n"), [
				"Comparison review: version 1 against version 2",
				...Array.from(
					{ length: 5 },
					(_, index) => `Part ${index + 1}: Accepted`,
				),
				"Part 6: Refused — Our payment cycle needs 30 days.",
				"Part 7: Refused — Keep the agreed notice period.",
				"",
				"Outstanding at save",
				`Part 8: Asked Alex; kept current value. ${questionLink}`,
			]);
			if (evidenceDir) {
				await result.scrollIntoViewIfNeeded();
				await page.screenshot({
					path: join(evidenceDir, `agreement-review-${width}.png`),
				});
			}
			await page.reload({ waitUntil: "domcontentloaded" });
			const saved = await version(3, 3);
			await activate(saved.getByRole("button", { name: "Version note" }));
			await saved.getByText("Outstanding at save", { exact: false }).waitFor();
			for (const revision of [proposed.revision, base.revision]) {
				assert.equal(
					await saved
						.getByRole("link", { name: `version ${revision}`, exact: true })
						.getAttribute("href"),
					`/outputs/${outputId}?sourceVersion=${revision}`,
				);
			}
			assert.equal(
				await saved
					.getByRole("link", { name: "Open question" })
					.getAttribute("href"),
				questionLink,
			);
			await page.close();
			console.log(
				`${width}px: 8/8 recorded, 5 applied, 2 refused with reasons, 1 open for Alex with the old amount. One clean revision and its linked note survived reload.`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
