import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { chromium, type FrameLocator, type Page } from "playwright";
import { buildDesignReviewStarter } from "../scripts/build-design-review-starter";
import { App } from "../src/runtime-apps/design-review/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const designer = { id: "dev-operator", name: "Jo Vega" };
const reviewer = { id: "demo-riley", name: "Riley Chen" };
const tedi = { kind: "tedi", id: "demo-review-tedi", name: "Review helper" };
const {
	gadgets: [starter],
} = await buildDesignReviewStarter();
assert(starter?.files);
const manifest = {
	...starter.manifest,
	config: {
		...starter.manifest.config,
		settings: {
			...starter.manifest.config?.settings,
			designerId: designer.id,
			people: [designer, reviewer],
			reviewAgents: [tedi],
		},
	},
};
const fixture = await startFixtureServer("/", { shared: false });

async function rpc<T>(page: Page, method: string, json: object): Promise<T> {
	const response = await page.request.post(
		`${fixture.origin}/api/rpc/${method}`,
		{ data: { json } },
	);
	assert(response.ok(), `${method}: ${await response.text()}`);
	return (await response.json()).json;
}

async function examplePicture(page: Page, variant: number) {
	const url = await page.evaluate((variant) => {
		const canvas = document.createElement("canvas");
		canvas.width = 600;
		canvas.height = 320;
		const art = canvas.getContext("2d")!;
		art.fillStyle = ["#eab488", "#aedbd0", "#99adcf"][variant]!;
		art.fillRect(0, 0, 600, 320);
		art.fillStyle = "#f8e4a3";
		art.beginPath();
		art.arc(440 - variant * 50, 102, 56, 0, Math.PI * 2);
		art.fill();
		art.fillStyle = "#2b5756";
		art.beginPath();
		art.moveTo(0, 320);
		art.lineTo(190 + variant * 35, 135);
		art.lineTo(386, 263);
		art.lineTo(526, 184);
		art.lineTo(600, 239);
		art.lineTo(600, 320);
		art.fill();
		art.fillStyle = "#fffbdf";
		art.font = "bold 30px sans-serif";
		art.fillText("FIELD NOTES", 32, 283);
		return canvas.toDataURL("image/png");
	}, variant);
	return {
		name: `field-notes-${variant}.png`,
		mimeType: "image/png",
		buffer: Buffer.from(url.split(",")[1]!, "base64"),
	};
}

const initial =
	"Good gear goes further. Built for the long way home. Available this spring.";
const revised =
	"Field Notes collection.\nBuilt for the long way home. Available this spring.";

async function replace(
	frame: FrameLocator,
	name: string,
	body: string | Awaited<ReturnType<typeof examplePicture>>,
	revision: number,
) {
	await frame.getByRole("button", { name, exact: true }).click();
	await frame
		.getByText(revision === 1 ? "Add first version" : "Replace this version", {
			exact: true,
		})
		.click();
	if (typeof body === "string" && revision === 1)
		await frame.getByLabel("Or upload a plain text file").setInputFiles({
			name: "intro.txt",
			mimeType: "text/plain",
			buffer: Buffer.from(body),
		});
	else if (typeof body === "string")
		await frame.getByLabel("Copy text").fill(body);
	else await frame.getByLabel("Picture file").setInputFiles(body);
	await frame.getByRole("button", { name: "Save version" }).click();
	await frame
		.getByRole("region", { name: "File preview" })
		.getByText(`Version ${revision}`, { exact: true })
		.waitFor();
}

async function post(frame: FrameLocator, text: string) {
	await frame.getByLabel("Comment", { exact: true }).fill(text);
	await frame.getByRole("button", { name: "Post comment" }).click();
	await frame.getByRole("article").filter({ hasText: text }).waitFor();
}

async function selectPassage(frame: FrameLocator, start: number, end: number) {
	await frame.getByLabel("Copy preview").evaluate(
		(element: HTMLTextAreaElement, [start, end]) => {
			element.focus();
			element.setSelectionRange(start, end);
		},
		[start, end] as const,
	);
	await frame.getByRole("button", { name: "Use selected passage" }).click();
}

try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			using db = new Database(":memory:");
			const kv = new Map<string, unknown>();
			const storage = {
				sql: {
					exec(sql: string, ...params: (string | number)[]) {
						return { toArray: () => db.query(sql).all(...params) };
					},
				},
				kv: {
					get: (key: string) => kv.get(key),
					put: (key: string, value: unknown) => kv.set(key, value),
					delete: (key: string) => kv.delete(key),
				},
				transactionSync: <T>(run: () => T) => db.transaction(run)(),
			};
			const options = {
				viewport: { width, height: 900 },
				hasTouch: width === 375,
				colorScheme: width === 375 ? ("dark" as const) : ("light" as const),
			};
			const designerPage = await browser.newPage(options);
			const reviewerPage = await browser.newPage(options);
			try {
				const { workspace } = await rpc<{ workspace: { id: string } }>(
					designerPage,
					"osWorkspaces/workspaces/create",
					{
						name: "Field Notes review",
						visibility: "org",
					},
				);
				const workspaceId = workspace.id;
				const { gadget } = await rpc<{ gadget: { id: string } }>(
					designerPage,
					"osWorkspaces/gadgets/create",
					{
						workspaceId,
						name: starter.name,
					},
				);
				await rpc(designerPage, "osWorkspaces/gadgets/revise", {
					workspaceId,
					gadgetId: gadget.id,
					expectedRevision: 0,
					manifest,
					files: starter.files,
				});
				const url = `${fixture.origin}/workspace/${workspaceId}?pane=workpiece&workpiece=gadget%3A${gadget.id}${width === 1440 ? "&focus=true" : ""}`;
				const actor = (id: string, kind = "user") =>
					new App(
						{ storage },
						{
							CONFIG: manifest.config,
							CALLER: {
								principal: { kind, id },
								actorUserId: kind === "user" ? id : null,
								role: "use",
								preview: false,
							},
						},
					);
				const errors: string[] = [];
				async function connect(page: Page, id: string) {
					page.on("pageerror", (error) => errors.push(error.message));
					await routeSandboxProxy(page);
					await page.route("**/api/rpc/osAppRuntime/call", async (route) => {
						const { method, args, gadgetId, session } = route
							.request()
							.postDataJSON().json;
						assert.equal(gadgetId, gadget.id);
						assert(String(session).startsWith(`fixture-only:${gadget.id}:`));
						const app = actor(id);
						const result = await Reflect.apply(
							Reflect.get(app, method),
							app,
							args,
						);
						await route.fulfill({ json: { json: { result } } });
					});
					await page.goto(url);
					return page
						.frameLocator('iframe[title="Design review"]')
						.frameLocator("iframe");
				}
				const design = await connect(designerPage, designer.id);
				await design.getByText("No open points.", { exact: true }).waitFor();
				const cover = await examplePicture(designerPage, 0);
				const detail = await examplePicture(designerPage, 1);
				const changedCover = await examplePicture(designerPage, 2);
				await replace(design, "Cover image", cover, 1);
				await replace(design, "Detail image", detail, 1);
				await replace(design, "Intro copy", initial, 1);
				const review = await connect(reviewerPage, reviewer.id);
				await review.getByText("No open points.", { exact: true }).waitFor();
				assert.equal(await review.getByText("Replace this version").count(), 0);
				assert.deepEqual(actor("unlisted").list(), { error: "denied" });
				assert.deepEqual(
					actor(reviewer.id).decide({
						id: crypto.randomUUID(),
						decision: "accepted",
					}),
					{ error: "denied" },
				);

				const image = review.getByRole("img", { name: "Cover image" });
				await image.waitFor();
				const bounds = await image.boundingBox();
				assert(bounds && bounds.width > 0 && bounds.height > 0);
				for (const [x, y] of [
					[0.55, 0.12],
					[0.89, 0.52],
				] as const) {
					const position = {
						x: Math.round(bounds.width * x),
						y: Math.round(bounds.height * y),
					};
					if (width === 375) await image.tap({ position });
					else await image.click({ position });
				}
				await post(review, "Move the sun closer to the edge.");
				await review
					.getByRole("button", { name: "Detail image", exact: true })
					.click();
				await review
					.getByText("Enter region coordinates", { exact: true })
					.click();
				for (const [label, value] of Object.entries({
					"From left (%)": "10",
					"From top (%)": "55",
					"Width (%)": "35",
					"Height (%)": "36",
				}))
					await review.getByLabel(label, { exact: true }).fill(value);
				await review.getByRole("button", { name: "Use this region" }).click();
				await post(review, "Keep the lettering inside the safe area.");

				await review
					.getByRole("button", { name: "Intro copy", exact: true })
					.click();
				const quote = "Built for the long way home.";
				const start = initial.indexOf(quote);
				await selectPassage(review, start, start + quote.length);
				await post(review, "Make this line shorter.");

				await selectPassage(design, start, start + quote.length);
				await post(design, "Keep this line exactly as written.");
				const machine = actor(tedi.id, "tedi");
				assert.equal(machine.read({ slot: 2, revision: 1 }).body, initial);
				const machineView = machine.list();
				assert(machineView.points);
				const conflictingId = machineView.points.find(
					({ text }: { text: string }) =>
						text === "Keep this line exactly as written.",
				).id;
				assert.deepEqual(
					machine.decide({ id: conflictingId, decision: "accepted" }),
					{ error: "denied" },
				);
				await design.getByRole("button", { name: "Reload packet" }).click();
				await design.getByText("Open: 4", { exact: true }).waitFor();
				const point = (text: string) =>
					design.getByRole("article").filter({ hasText: text });
				await point("Make this line shorter.")
					.getByRole("button", { name: "Decline" })
					.click();
				await design.getByText("Open: 3", { exact: true }).waitFor();
				await point("Keep this line exactly as written.")
					.getByRole("button", { name: "Accept" })
					.click();
				await design.getByText("Open: 2", { exact: true }).waitFor();

				await replace(design, "Cover image", changedCover, 2);
				await replace(design, "Detail image", detail, 2);
				await replace(design, "Intro copy", revised, 2);
				const removed = point("Move the sun closer to the edge.");
				const mappedImage = point("Keep the lettering inside the safe area.");
				await removed.getByText("Could not map to current version").waitFor();
				assert.equal(
					await removed
						.getByRole("button", { name: "Open current location" })
						.count(),
					0,
				);
				await mappedImage.getByText("Mapped to current version").waitFor();
				await design.getByText("Decided: 2", { exact: true }).click();
				const mappedText = point("Keep this line exactly as written.");
				await mappedText.getByText("Mapped to current version").waitFor();
				await mappedText.getByText(/· Accepted$/).waitFor();
				await point("Make this line shorter.")
					.getByText(/· Declined$/)
					.waitFor();
				await mappedText
					.getByRole("button", { name: "Open current location" })
					.click();
				await design
					.locator("mark")
					.getByText(quote, { exact: true })
					.waitFor();
				assert.match(
					await design.locator(".passage").innerText(),
					/^Field Notes collection\./,
				);
				assert(
					await design
						.locator("main")
						.evaluate((element) => element.scrollWidth <= window.innerWidth),
				);
				const evidence = process.env.DESIGN_REVIEW_EVIDENCE_DIR;
				if (evidence) {
					await designerPage.screenshot({
						path: `${evidence}/design-review-${width}.png`,
					});
					if (width === 375) {
						await design
							.getByRole("region", { name: "Review points" })
							.evaluate((element) =>
								element.scrollIntoView({ block: "start" }),
							);
						await designerPage.screenshot({
							path: `${evidence}/design-review-375-queue.png`,
						});
					}
				}

				await mappedText
					.getByRole("button", { name: "Open original location" })
					.click();
				await design
					.getByText("Original · Version 1", { exact: true })
					.waitFor();
				assert.equal(await design.locator(".passage").innerText(), initial);
				await removed
					.getByRole("button", { name: "Open original location" })
					.click();
				await design.getByRole("img", { name: "Cover image" }).waitFor();
				assert.equal(
					await design
						.getByRole("img", { name: "Cover image" })
						.getAttribute("src"),
					`data:image/png;base64,${cover.buffer.toString("base64")}`,
				);
				assert(await design.locator(".box").isVisible());
				if (evidence && width === 1440)
					await designerPage.screenshot({
						path: `${evidence}/design-review-1440-original.png`,
					});
				await mappedImage
					.getByRole("button", { name: "Open current location" })
					.click();
				await design.getByRole("img", { name: "Detail image" }).waitFor();
				assert(await design.locator(".box").isVisible());

				await replace(design, "Intro copy", `${quote}\n${quote}`, 3);
				await design.getByText("Decided: 2", { exact: true }).click();
				await mappedText
					.getByText("Could not map to current version")
					.waitFor();
				assert.deepEqual(errors, []);
				console.log(
					`PASS ${width}px: mixed packet, independent decisions, original regions and passages, current mappings and ambiguous locations`,
				);
			} finally {
				await designerPage.close();
				await reviewerPage.close();
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await fixture.stop();
}
