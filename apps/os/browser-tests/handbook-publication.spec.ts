import assert from "node:assert/strict";
import { chromium } from "playwright";
import { buildHandbookPublicationStarter } from "../scripts/build-handbook-publication-starter";
import manifest from "../src/runtime-apps/handbook-publication/manifest.json";
import { App } from "../src/runtime-apps/handbook-publication/server.js";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

type Ref = { id: string };
type Revision = Ref & { revision: number; content: object };
const initialRule = "Keep access logs for 30 days.";
const approvedRule = "Keep access logs for 14 days.";
const draftOnly = "Draft: delete access logs after one day.";
const summary = "Reduced access log retention from 30 days to 14 days.";
const readerEmail = "kai@example.test";
const { draftSlot, publishedSlot } = manifest.config.settings;
const owners = [
	{ id: "sample-maya", name: "Maya Chen" },
	{ id: "sample-ren", name: "Ren Ortiz" },
];
const {
	gadgets: [starter],
} = await buildHandbookPublicationStarter();
assert(starter?.files);
const server = await startFixtureServer("/", { shared: false });

try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const viewport = { width, height: 900 };
			const author = await browser.newPage({ viewport });
			const reader = await browser.newPage({ viewport });
			await routeSandboxProxy(author);
			async function rpc<T>(method: string, json: object): Promise<T> {
				const response = await author.request.post(
					`${server.origin}/api/rpc/${method}`,
					{
						data: { json },
					},
				);
				assert(response.ok(), `${method}: ${await response.text()}`);
				return (await response.json()).json;
			}
			const { workspace } = await rpc<{ workspace: Ref }>(
				"osWorkspaces/workspaces/create",
				{ name: "Handbook team", visibility: "private" },
			);
			const document = (text: string) => ({
				kind: "document",
				richText: {
					type: "doc",
					content: [
						{
							type: "heading",
							attrs: { level: 2 },
							content: [{ type: "text", text: "Access logs" }],
						},
						{
							type: "paragraph",
							content: text ? [{ type: "text", text }] : [],
						},
					],
				},
			});
			const createDoc = (title: string, text: string) =>
				rpc<{ output: Ref }>("osWorkspaces/outputs/create", {
					workspaceId: workspace.id,
					title,
					kind: "document",
					content: document(text),
				});
			const { output: draft } = await createDoc("Handbook draft", initialRule);
			const { output: published } = await createDoc("Published handbook", "");
			const get = (outputId: string) =>
				rpc<{ output: Ref; currentRevision: Revision }>(
					"osWorkspaces/outputs/get",
					{ outputId },
				);
			const saveDraft = async (text: string) =>
				rpc("osWorkspaces/outputs/revise", {
					outputId: draft.id,
					expectedRevision: (await get(draft.id)).currentRevision.revision,
					content: document(text),
				});
			const { gadget } = await rpc<{ gadget: Ref }>(
				"osWorkspaces/gadgets/create",
				{
					workspaceId: workspace.id,
					name: starter.name,
				},
			);
			const config = {
				...manifest.config,
				settings: { ...manifest.config.settings, reviewOwners: owners },
			};
			await rpc("osWorkspaces/gadgets/revise", {
				workspaceId: workspace.id,
				gadgetId: gadget.id,
				manifest: { ...starter.manifest, config },
				files: starter.files,
			});
			const { share } = await rpc<{ share: Ref & { url: string } }>(
				"osShares/shares/create",
				{
					resourceType: "output",
					resourceId: published.id,
					access: "invited",
					role: "viewer",
				},
			);
			await rpc("osShares/shares/invitees/add", {
				shareId: share.id,
				email: readerEmail,
			});

			// The fixture cannot host Dynamic Workers. Run the app's real server
			// with fixture file reads and compare-and-swap writes.
			const pending = new Map();
			const storage = {
				kv: {
					get: pending.get.bind(pending),
					put: pending.set.bind(pending),
					delete: pending.delete.bind(pending),
				},
			};
			const notices: unknown[] = [];
			const appFor = (kind: string, actorUserId: string, role: string) =>
				new App(
					{ storage },
					{
						CONFIG: config,
						CALLER: { principal: { kind, id: actorUserId }, actorUserId, role },
						TEDIX: {
							async outputsRead(slot: string) {
								assert([draftSlot, publishedSlot].includes(slot));
								const { output, currentRevision } = await get(
									slot === draftSlot ? draft.id : published.id,
								);
								return {
									output,
									revision: {
										...currentRevision,
										accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
									},
								};
							},
							async outputsWrite(
								slot: string,
								{
									expectedOutputId,
									readerNotice,
									...input
								}: {
									expectedOutputId: string;
									readerNotice: unknown;
								},
							) {
								assert.equal(slot, publishedSlot);
								assert.equal(expectedOutputId, published.id);
								const result = await rpc("osWorkspaces/outputs/revise", {
									...input,
									outputId: published.id,
								});
								notices.push(readerNotice);
								return result;
							},
						},
					},
				);
			const app = appFor("user", "sample-author", "build");
			await author.route("**/api/rpc/osAppRuntime/call", async (route) => {
				const { method, args } = route.request().postDataJSON().json;
				assert(
					["review", "publish", "sectionReviews", "saveSectionReview"].includes(
						method,
					),
				);
				const result = await Reflect.apply(Reflect.get(app, method), app, args);
				await route.fulfill({ json: { json: { result } } });
			});
			const appUrl = `${server.origin}/workspace/${workspace.id}?workpiece=gadget%3A${gadget.id}&pane=workpiece`;
			await author.goto(appUrl);
			const frame = author
				.frameLocator(`iframe[title="${starter.name}"]`)
				.frameLocator("iframe");
			const review = () =>
				frame.getByRole("button", { name: "Review saved version" }).click();
			const publish = () =>
				frame.getByRole("button", { name: "Approve and publish" }).click();
			const fillNote = async (text: string, date: string, passage: string) => {
				await frame.getByLabel("What changed").fill(text);
				await frame.getByLabel("Effective date").fill(date);
				await frame.getByLabel("Quote from the changed passage").fill(passage);
			};
			const reviewer = appFor("user", owners[0].id, "use");
			const other = appFor("user", owners[1].id, "use");
			await frame
				.getByLabel("Review owner")
				.selectOption({ label: owners[0].name });
			await frame.getByLabel("Review date", { exact: true }).fill("2020-02-01");
			await frame.getByRole("button", { name: "Save section review" }).click();
			await frame.getByText(/Maya Chen · 2020-02-01 · Overdue/).waitFor();
			assert.equal(
				(await reviewer.sectionReviews()).sections[0].review?.overdue,
				true,
			);
			assert.deepEqual((await other.sectionReviews()).sections, []);
			const reviewerPage = await browser.newPage({ viewport });
			await routeSandboxProxy(reviewerPage);
			await reviewerPage.route(
				"**/api/rpc/osWorkspaces/workspaces/openItem",
				async (route) => {
					const response = await route.fetch();
					const body = await response.json();
					await route.fulfill({
						response,
						json: {
							json: {
								...body.json,
								opened: { ...body.json.opened, role: "use", isOwner: false },
							},
						},
					});
				},
			);
			await reviewerPage.route(
				"**/api/rpc/osAppRuntime/call",
				async (route) => {
					assert.equal(
						route.request().postDataJSON().json.method,
						"sectionReviews",
					);
					await route.fulfill({
						json: { json: { result: await reviewer.sectionReviews() } },
					});
				},
			);
			await reviewerPage.goto(appUrl);
			const reviewerFrame = reviewerPage
				.frameLocator(`iframe[title="${starter.name}"]`)
				.frameLocator("iframe");
			await reviewerFrame
				.getByRole("heading", { name: "My section reviews" })
				.waitFor();
			await reviewerFrame
				.getByText(/Maya Chen · 2020-02-01 · Overdue/)
				.waitFor();
			assert.equal(
				await reviewerFrame
					.getByRole("button", { name: "Save section review" })
					.count(),
				0,
			);
			await frame.getByLabel("Review date", { exact: true }).fill("2099-02-01");
			await frame.getByLabel("Flag for review").check();
			await frame.getByRole("button", { name: "Save section review" }).click();
			await frame.getByText(/Maya Chen · 2099-02-01 · Flagged/).waitFor();
			const { review: assignment } = (await reviewer.sectionReviews())
				.sections[0];
			assert.equal(assignment?.overdue, false);
			assert.equal(assignment?.flagged, true);
			await reviewerFrame
				.getByRole("button", { name: "Refresh sections" })
				.click();
			await reviewerFrame
				.getByText(/Maya Chen · 2099-02-01 · Flagged/)
				.waitFor();
			await reviewerPage.close();
			await assert.rejects(
				appFor("share_session", "sample-link", "use").sectionReviews(),
				/^Error: access$/,
			);
			await fillNote("Initial rule.", "2027-01-01", initialRule);
			await review();
			await frame
				.getByRole("heading", { name: "Review saved version 1" })
				.waitFor();
			const { token } = pending.get("review:sample-author");
			assert.deepEqual(
				await appFor("user", "another-author", "build").publish({ token }),
				{
					status: "changed",
				},
			);
			await assert.rejects(
				appFor("user", "sample-author", "use").publish({ token }),
				/^Error: access$/,
			);
			await assert.rejects(
				appFor("external_agent", "sample-author", "build").publish({ token }),
				/^Error: access$/,
			);
			await publish();
			await frame.getByText(/^Published version 1\./).waitFor();
			const initialPublication = (await get(published.id)).currentRevision
				.revision;

			await reader.goto(share.url);
			const guest = reader.getByRole("main");
			await guest
				.getByRole("textbox", { name: "Email", exact: true })
				.fill(readerEmail);
			await guest.getByRole("button", { name: "Show sample code" }).click();
			const codeText = await guest
				.getByText(/^Sample code: \d{6}$/)
				.innerText();
			await guest
				.getByRole("textbox", { name: "6-digit code" })
				.fill(codeText.slice(-6));
			const redeemed = reader.waitForResponse((response) =>
				response.url().endsWith("/os-shared/email/verify"),
			);
			await guest.getByRole("button", { name: "Open shared link" }).click();
			const { sessionToken } = await (await redeemed).json();
			assert(sessionToken);
			const readerBody = guest.locator("[data-shared-output]");
			await readerBody.getByText(initialRule, { exact: true }).waitFor();
			await saveDraft(draftOnly);
			await fillNote(summary, "2027-03-01", draftOnly);
			await review();
			await frame.getByText(draftOnly, { exact: true }).waitFor();
			await saveDraft(approvedRule);
			await publish();
			await frame
				.getByText(/^The draft or published handbook changed/)
				.waitFor();
			assert.equal(
				(await get(published.id)).currentRevision.revision,
				initialPublication,
			);
			assert.deepEqual(notices, [
				{ passage: initialRule, effectiveDate: "2027-01-01" },
			]);
			await fillNote(summary, "2027-03-01", approvedRule);
			await review();
			await frame.getByText(approvedRule, { exact: true }).waitFor();
			await reader.reload();
			await readerBody.getByText(initialRule, { exact: true }).waitFor();
			assert.equal(
				await readerBody.getByText(summary, { exact: true }).count(),
				0,
			);
			assert(
				await frame
					.locator("main")
					.evaluate(
						(node) => node.scrollWidth <= document.documentElement.clientWidth,
					),
			);
			const evidence = process.env.HANDBOOK_EVIDENCE_DIR;
			if (evidence)
				await author.screenshot({ path: `${evidence}/author-${width}.png` });
			await publish();
			await frame.getByText(/^Published version 3\./).waitFor();
			assert.equal(
				(await get(published.id)).currentRevision.revision,
				initialPublication + 1,
			);
			assert.deepEqual(notices[1], {
				passage: approvedRule,
				effectiveDate: "2027-03-01",
			});
			const nextToken = pending.get("review:sample-author");
			assert.equal(nextToken, undefined);
			await assert.rejects(
				app.review({
					summary,
					effectiveDate: "2027-03-01",
					passage: approvedRule,
				}),
				/^Error: invalidPassage$/,
			);
			await saveDraft(draftOnly);
			await reader.reload();
			assert.equal(reader.url(), share.url);
			await readerBody.getByText(approvedRule, { exact: true }).waitFor();
			await readerBody.getByRole("heading", { name: "What changed" }).waitFor();
			await readerBody.getByText(summary, { exact: true }).waitFor();
			await readerBody
				.getByText("Effective from 2027-03-01", { exact: true })
				.waitFor();
			for (const text of [
				draftOnly,
				initialRule,
				"Version history",
				"Restore",
				"Handbook team",
				"Maya Chen",
				"Flagged",
			]) {
				assert.equal(await guest.getByText(text, { exact: true }).count(), 0);
			}
			assert.equal(
				await guest.getByRole("link", { name: /draft|workspace/i }).count(),
				0,
			);
			const privateFile = await reader.request.post(
				`${server.origin}/api/os-shared/output`,
				{
					data: { sessionToken, outputId: draft.id },
				},
			);
			assert.equal(privateFile.status(), 404);
			assert(
				await reader.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
			if (evidence)
				await reader.screenshot({ path: `${evidence}/reader-${width}.png` });
			await author.close();
			await reader.close();
			console.log(
				`PASS ${width}px: named owner sees overdue and flagged sections; stale and repeat publications refused; guest sees only the approved version and the change note`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
