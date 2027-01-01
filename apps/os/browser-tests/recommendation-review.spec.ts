import assert from "node:assert/strict";
import { chromium, type Page } from "playwright";
import { uid } from "../dev/demo-pack";
import { WORKSPACE_REVENUE } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

delete process.env.TEDIX_OS_FIXTURE_PACK;
const server = await startFixtureServer("/", { shared: false });
const workspace = `/workspace/${WORKSPACE_REVENUE}`;
const decisions = `${workspace}?pane=workpiece&workpiece=gadget%3A${uid(49, 11)}`;

async function rpc<T>(page: Page, method: string, json: unknown): Promise<T> {
	const response = await page.request.post(
		`${server.origin}/api/rpc/${method}`,
		{ data: { json } },
	);
	assert(response.ok(), `${method}: ${await response.text()}`);
	return (await response.json()).json;
}

async function choose(page: Page, picker: string, label: string) {
	await page.getByLabel(picker, { exact: true }).click();
	await page.getByRole("option", { name: label, exact: true }).click();
}

const fits = (page: Page) =>
	page.evaluate(
		() => document.documentElement.scrollWidth <= window.innerWidth,
	);

try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const options = {
				viewport: { width, height: 850 },
				hasTouch: width === 375,
			};
			const maya = await browser.newPage(options);
			const alex = await browser.newPage({
				...options,
				extraHTTPHeaders: { "x-tedix-sample-person": "demo-alex" },
			});
			const question = `Should we buy from Alder Supply (${width}) and confirm the five-day delivery for the next order, based on the prices and terms in the saved comparison and the recommendation?`;
			const docTitle = `Alder recommendation ${width}`;
			const sheetTitle = `Supplier comparison ${width}`;
			const doc = (text: string) => ({
				kind: "document",
				blocks: [{ type: "paragraph", text }],
			});
			const sheet = (text: string) => ({
				kind: "sheet",
				columns: ["Supplier"],
				rows: [[text]],
			});
			async function save(
				title: string,
				content: ReturnType<typeof doc> | ReturnType<typeof sheet>,
			) {
				return rpc<{ output: { id: string }; revision: { id: string } }>(
					maya,
					"osWorkspaces/outputs/create",
					{
						workspaceId: WORKSPACE_REVENUE,
						title,
						kind: content.kind,
						content,
					},
				);
			}
			const recommendation = await save(
				docTitle,
				doc("Alder can deliver in five days."),
			);
			const comparison = await save(sheetTitle, sheet("Alder quoted €99"));
			await maya.goto(server.origin + decisions);
			await maya
				.getByRole("button", { name: "Recommendation reviews", exact: true })
				.click();
			await maya
				.getByRole("button", { name: "Ask for a decision", exact: true })
				.click();
			await choose(maya, "Choose a reviewer", "Alex");
			await choose(maya, "Choose recommendation document", docTitle);
			await choose(maya, "Choose comparison sheet", sheetTitle);
			const questionField = maya.getByRole("textbox", {
				name: "Decision question",
			});
			await questionField.fill(question);
			assert(
				await questionField.evaluate(
					(field) =>
						field.scrollWidth <= field.clientWidth &&
						field.scrollHeight <= field.clientHeight,
				),
				`The full decision question is visible at ${width} px`,
			);
			assert(await fits(maya));
			const sent = maya.waitForResponse(
				(response) =>
					response.url().endsWith("/workInteractions/create") && response.ok(),
			);
			await maya.getByRole("button", { name: "Send decision request" }).click();
			const { json: request } = await (await sent).json();
			assert.equal(request.creatorId, "dev-operator");
			assert.equal(request.requestedFromId, "demo-alex");
			assert.deepEqual(
				request.metadata.decisionSources.map(
					({ id, revisionId }: { id: string; revisionId: string }) => [
						id,
						revisionId,
					],
				),
				[
					[recommendation.output.id, recommendation.revision.id],
					[comparison.output.id, comparison.revision.id],
				],
			);
			const answer = width === 1440 ? "Yes" : "No";
			const reason =
				width === 1440
					? "The five-day delivery fits."
					: "We need a two-day delivery.";
			await maya.getByRole("link", { name: "Open request" }).click();
			await maya.getByText("Waiting for the named reviewer.").waitFor();
			assert.equal(
				await maya.getByRole("button", { name: "Save Yes" }).count(),
				0,
			);
			const refused = await maya.request.post(
				`${server.origin}/api/rpc/workInteractions/respond`,
				{
					data: {
						json: {
							requestId: request.id,
							expectedRequestVersion: request.version,
							responseKind: "answer",
							resolvesRequest: true,
							body: "An answer from the requester.",
							metadata: { cardAction: "yes" },
						},
					},
				},
			);
			assert.equal(refused.status(), 403);

			await alex.goto(server.origin + decisions);
			const reasonField = alex.getByRole("textbox", {
				name: "Reason for your decision",
			});
			await reasonField.waitFor();
			assert(
				await alex.getByRole("button", { name: `Save ${answer}` }).isDisabled(),
			);
			assert(await fits(alex));
			await reasonField.fill(reason);
			const submitted = alex.waitForResponse(
				(response) =>
					response.url().endsWith("/workInteractions/respond") && response.ok(),
			);
			await alex.getByRole("button", { name: `Save ${answer}` }).click();
			const {
				json: { response },
			} = await (await submitted).json();
			assert.equal(response.respondedById, "demo-alex");
			assert.equal(response.metadata.cardAction, answer.toLowerCase());
			assert.equal(response.body, reason);
			assert(Number.isFinite(Date.parse(response.respondedAt)));

			await rpc(maya, "osWorkspaces/outputs/revise", {
				outputId: recommendation.output.id,
				content: doc("Updated delivery date."),
			});
			await rpc(maya, "osWorkspaces/outputs/revise", {
				outputId: comparison.output.id,
				content: sheet("Updated quote"),
			});
			await maya.goto(server.origin + decisions);
			await maya
				.getByRole("button", { name: "Recommendation reviews", exact: true })
				.click();
			await maya.getByRole("link", { name: question, exact: true }).click();
			await maya.getByText(reason, { exact: true }).waitFor();
			const outcome = maya.locator("[data-decision-outcome]");
			await outcome.getByText(answer, { exact: true }).waitFor();
			await outcome.getByText(/By Alex/).waitFor();
			assert.equal(
				await outcome.locator("time").getAttribute("datetime"),
				response.respondedAt,
			);
			for (const [title, value, id] of [
				[docTitle, "Alder can deliver in five days.", recommendation.output.id],
				[sheetTitle, "Alder quoted €99", comparison.output.id],
			]) {
				await maya.getByRole("button", { name: title, exact: true }).click();
				const source = maya.getByRole("dialog");
				await source.getByText(value, { exact: true }).waitFor();
				assert.equal(
					await source
						.getByRole("link", { name: "Open file version 1" })
						.getAttribute("href"),
					`/outputs/${id}?sourceVersion=1`,
				);
				assert(await fits(maya));
				await maya.keyboard.press("Escape");
				await source.waitFor({ state: "hidden" });
			}
			await maya.close();
			await alex.close();
			console.log(
				`PASS at ${width} px: Maya requested a decision, Alex saved ${answer} with a reason, and Maya recovered both earlier file versions from Decisions.`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
