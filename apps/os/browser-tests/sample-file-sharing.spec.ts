import assert from "node:assert/strict";
import { chromium, type Locator, type Page } from "playwright";
import { SAMPLE_SHARE_SESSION_HEADER } from "../src/shared/sample-share-session";
import { startFixtureServer } from "./fixture-server";

async function enterSampleCode(form: Locator, email: string) {
	await form.getByRole("textbox", { name: "Email", exact: true }).fill(email);
	await form.getByRole("button", { name: "Show sample code" }).click();
	const delivered = form.getByText(/^Sample code: \d{6}$/);
	await delivered.waitFor();
	const code = (await delivered.innerText()).match(/\d{6}$/)![0];
	await form.getByRole("textbox", { name: "6-digit code" }).fill(code);
	await form.getByRole("button", { name: "Open shared link" }).click();
}

async function walkNamedEditor(owner: Page, recipient: Page, width: number) {
	const email = "kai@example.test";
	const title = `Named editor walk ${width}`;
	const edit = `Kai saved this at ${width}px.`;
	await owner
		.getByRole("button", { name: "Search", exact: true })
		.filter({ visible: true })
		.first()
		.click();
	const search = owner.getByRole("dialog", { name: "Quick search" });
	await search.getByRole("combobox").fill("New doc");
	await search.getByText("New doc", { exact: true }).click();
	const creation = owner.getByRole("dialog", { name: "New doc" });
	await creation.getByRole("textbox", { name: "Title" }).fill(title);
	await creation.getByRole("combobox", { name: "Workspace" }).click();
	await owner.getByRole("option", { name: "Finance ops", exact: true }).click();
	const created = owner.waitForResponse(
		(response) =>
			response.url().endsWith("/osWorkspaces/outputs/create") && response.ok(),
	);
	await creation.getByRole("button", { name: "Create doc" }).click();
	const {
		json: { output },
	} = await (await created).json();

	const shareButton = /^Share this (doc|file)$/i;
	await owner.getByRole("button", { name: shareButton }).click();
	const share = owner.getByRole("dialog", { name: shareButton });
	const invite = share.getByRole("form", { name: "Share with a person" });
	await invite
		.getByRole("textbox", { name: "Name or email address" })
		.fill(email);
	await invite.getByRole("combobox", { name: "File access" }).click();
	await owner.getByRole("option", { name: "Can edit" }).click();
	const added = owner.waitForResponse(
		(response) =>
			response.url().endsWith("/osShares/shares/people/add") && response.ok(),
	);
	await invite.getByRole("button", { name: "Share", exact: true }).click();
	await invite.getByText(`Shared with ${email}. They can edit.`).waitFor();
	const { json: grant } = await (await added).json();
	assert.equal(grant.invitee.fileRole, "edit");
	assert.equal(grant.invitee.email, email);
	await share
		.getByRole("paragraph")
		.filter({ hasText: /^Only people you invite$/ })
		.waitFor();
	await share
		.getByRole("combobox", { name: "What Kai Fictional can do" })
		.getByText("Can edit")
		.waitFor();
	await share.getByRole("button", { name: "Copy link" }).click();
	const url = await owner.evaluate(() => navigator.clipboard.readText());
	assert.equal(url, grant.url);

	await recipient.goto(url);
	const guest = recipient.getByRole("main");
	await enterSampleCode(guest, "robin@example.test");
	await guest.getByText(/Code invalid or expired/).waitFor();
	assert.equal(await guest.getByRole("heading", { name: title }).count(), 0);
	await enterSampleCode(guest, email);
	await guest.getByText(`Sample guest: ${email}`).waitFor();
	await guest.getByText(/You can edit/).waitFor();
	assert.equal(
		await guest.getByRole("button", { name: shareButton }).count(),
		0,
	);
	const editor = guest
		.frameLocator("iframe")
		.first()
		.frameLocator("iframe")
		.locator(".tiptap");
	await editor.waitFor();
	assert(await editor.isEditable());
	const saved = recipient.waitForResponse(
		(response) =>
			response.url().endsWith("/osWorkspaces/outputs/patch") && response.ok(),
	);
	await editor.press("End");
	await editor.press("Enter");
	await editor.pressSequentially(edit);
	await saved;
	await editor.getByText(edit, { exact: true }).waitFor();

	const origin = new URL(url).origin;
	const readSaved = async () => {
		const response = await owner.request.post(
			`${origin}/api/rpc/osWorkspaces/outputs/get`,
			{
				data: { json: { outputId: output.id } },
			},
		);
		assert(response.ok(), await response.text());
		return (await response.json()).json.currentRevision;
	};
	await recipient.reload();
	await editor.getByText(edit, { exact: true }).waitFor();
	const revision = await readSaved();
	assert.equal(revision.createdById, grant.invitee.userId);
	assert(JSON.stringify(revision.content).includes(edit));
	assert(
		await recipient.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	);

	const publicId = new URL(url).pathname.split("/")[2]!;
	const token = await recipient.evaluate(
		(id) => sessionStorage.getItem(`tedix.os.share.${id}`),
		publicId,
	);
	assert(token);
	const guestRpc = (operation: string, json: object) =>
		recipient.request.post(`${origin}/api/rpc/${operation}`, {
			headers: { [SAMPLE_SHARE_SESSION_HEADER]: token },
			data: { json },
		});
	const otherFile = await guestRpc("osWorkspaces/outputs/get", {
		outputId: "00000040-0000-4000-8000-000000000001",
	});
	assert.equal(otherFile.status(), 403);
	const rename = await guestRpc("osWorkspaces/outputs/rename", {
		outputId: output.id,
		title: "Out of scope",
	});
	assert.equal(rename.status(), 403);
	const downgrade = await owner.request.post(
		`${origin}/api/rpc/osShares/shares/people/add`,
		{
			data: {
				json: {
					resourceType: "output",
					resourceId: output.id,
					person: email,
					fileRole: "view",
				},
			},
		},
	);
	assert(downgrade.ok(), await downgrade.text());
	const patchAfterDowngrade = await guestRpc("osWorkspaces/outputs/patch", {
		outputId: output.id,
	});
	assert.equal(patchAfterDowngrade.status(), 403);
	await editor.waitFor({ state: "detached" });
	await guest.getByText(edit, { exact: true }).waitFor();
	console.log(
		`PASS ${width}px: shared a Finance ops doc with Kai, saved and reopened Kai's edit, and denied another person, other file access, rename, and edits after downgrade`,
	);
}

const why =
	"May's delivery budget includes the refundable crate deposit for the fictional Oak Street workshop. Keep the receipt until the last crate is returned on May 30.";

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const title = `Guest walk ${width}`;
			const ownerEmail = "sample-one@example.test";
			const guestEmail = "sample-two@example.test";
			const settings = {
				viewport: { width, height: 844 },
				hasTouch: width === 375,
			};
			const owner = await browser.newPage({
				...settings,
				permissions: ["clipboard-read", "clipboard-write"],
			});
			const guest = await browser.newPage(settings);
			try {
				await owner.goto(server.origin);
				await owner
					.getByRole("button", { name: "Search", exact: true })
					.filter({ visible: true })
					.first()
					.click();
				const search = owner.getByRole("dialog", { name: "Quick search" });
				await search.getByRole("combobox").fill("New sheet");
				await search.getByText("New sheet", { exact: true }).click();
				const creation = owner.getByRole("dialog", { name: "New sheet" });
				await creation.getByRole("textbox", { name: "Title" }).fill(title);
				await creation.getByRole("combobox", { name: "Workspace" }).click();
				await owner.getByRole("option").first().click();
				await creation.getByRole("button", { name: "Create sheet" }).click();
				const sheet = owner
					.frameLocator("iframe")
					.first()
					.frameLocator("iframe");
				const formula = sheet.getByRole("textbox", { name: "Formula bar" });
				await sheet.getByRole("gridcell", { name: /^A1: blank$/ }).click();
				const saved = owner.waitForResponse(
					(response) =>
						response.url().endsWith("/osWorkspaces/outputs/patch") &&
						response.ok(),
				);
				await formula.fill(why);
				await formula.press("Enter");
				await saved;
				await owner
					.getByRole("button", { name: "Share this file", exact: true })
					.click();
				const share = owner.getByRole("dialog", { name: "Share this file" });
				const invite = share.getByRole("form", { name: "Share with a person" });
				const role = invite.getByRole("combobox", { name: "File access" });
				await role.getByText("Can view").waitFor();
				assert(await role.isDisabled());
				const linkCreated = owner.waitForResponse(
					(response) =>
						response.url().endsWith("/osShares/shares/create") && response.ok(),
				);
				for (const email of [ownerEmail, guestEmail]) {
					await invite
						.getByRole("textbox", { name: "Name or email address" })
						.fill(email);
					await invite
						.getByRole("button", { name: "Share", exact: true })
						.click();
					await invite
						.getByText(`Shared with ${email}. They can view.`)
						.waitFor();
				}
				const {
					json: { share: link },
				} = await (await linkCreated).json();
				await share.getByRole("button", { name: "Copy link" }).click();
				const url = await owner.evaluate(() => navigator.clipboard.readText());
				assert.equal(url, link.url);
				await share
					.getByRole("button", { name: "Preview what people see" })
					.click();
				const preview = owner.getByRole("dialog", {
					name: "What people with this link see",
				});
				await preview
					.getByText(/Enter an invited fictional email address/)
					.waitFor();
				assert.equal(
					await preview.getByRole("heading", { name: title }).count(),
					0,
				);
				await enterSampleCode(preview, ownerEmail);
				await preview.getByText(`Sample preview as ${ownerEmail}`).waitFor();
				await preview.locator("[data-shared-output]").waitFor();
				assert.match(await preview.innerText(), /View only/);
				assert.equal(
					await owner.evaluate(
						(id) => sessionStorage.getItem(`tedix.os.share.${id}`),
						link.publicId,
					),
					null,
				);

				await guest.goto(url);
				const guestView = guest.getByRole("main");
				await guestView.getByText(/no email is sent/).waitFor();
				assert.equal(
					await guest.getByRole("heading", { name: title }).count(),
					0,
				);
				await enterSampleCode(guestView, "uninvited@example.test");
				await guestView.getByText(/Code invalid or expired/).waitFor();
				assert.equal(
					await guest.getByRole("heading", { name: title }).count(),
					0,
				);
				await enterSampleCode(guestView, guestEmail);
				await guestView.getByText(`Sample guest: ${guestEmail}`).waitFor();
				await guestView.getByRole("heading", { name: title }).waitFor();
				await guestView.locator("[data-shared-output]").waitFor();
				assert.match(await guestView.innerText(), /View only/);
				const readCell = guestView.getByRole("button", {
					name: /^Read full text of A1:/,
				});
				await readCell.waitFor();
				assert(
					await readCell.evaluate(
						(cell) => cell.scrollWidth > cell.clientWidth,
					),
				);
				const reader = guest.getByRole("dialog", { name: "Cell A1" });
				const assertWholeText = async () => {
					const text = reader.getByText(why, { exact: true });
					await text.waitFor();
					assert(
						await text.evaluate((note) => note.scrollWidth <= note.clientWidth),
					);
					const box = await text.boundingBox();
					assert(box && box.x >= 0 && box.x + box.width <= width);
				};

				await readCell.click();
				await assertWholeText();
				await reader
					.getByRole("button", { name: "Close", exact: true })
					.click();
				await reader.waitFor({ state: "hidden" });

				// Tab from the column header into the first clipped cell.
				await guestView.locator(".sheet-column-sort").last().focus();
				await guest.keyboard.press("Tab");
				await readCell.and(guest.locator(":focus")).waitFor();
				await guest.keyboard.press("Enter");
				await assertWholeText();
				await guest.keyboard.press("Escape");
				await reader.waitFor({ state: "hidden" });
				await readCell.and(guest.locator(":focus")).waitFor();

				if (settings.hasTouch) {
					await readCell.tap();
					await assertWholeText();
					await reader
						.getByRole("button", { name: "Close", exact: true })
						.tap();
					await reader.waitFor({ state: "hidden" });
				}
				assert.match(await guestView.innerText(), /View only/);
				assert.equal(
					await guestView.locator("iframe, [contenteditable=true]").count(),
					0,
				);
				console.log(
					`PASS ${width}px: full clipped cell text by click and keyboard${settings.hasTouch ? " and tap" : ""}, with view-only access`,
				);
				const fits = await guest.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				);
				assert(fits, `Guest page overflows at ${width}px`);

				const updateLink = async (operation: string, fields: object) => {
					const response = await owner.request.post(
						`${server.origin}/api/rpc/osShares/shares/${operation}`,
						{
							data: { json: { shareId: link.id, ...fields } },
						},
					);
					assert(response.ok(), await response.text());
				};
				await updateLink("setDisabled", { disabled: true });
				await guest.reload();
				await guest.locator("[data-share-unavailable]").waitFor();
				await updateLink("setDisabled", { disabled: false });
				await updateLink("update", { expiresAt: "2020-01-01T00:00:00.000Z" });
				await guest.reload();
				await guest.locator("[data-share-unavailable]").waitFor();
				const expiredPreview = await owner.request.post(
					`${server.origin}/api/os-shared/open`,
					{
						data: { id: link.publicId, preview: true },
					},
				);
				assert.equal(expiredPreview.status(), 404);
				console.log(
					`PASS ${width}px: created sheet, invited two guests, copied link, previewed, opened as a guest, and rejected uninvited, disabled and expired access`,
				);
				await owner.goto(server.origin);
				await walkNamedEditor(owner, guest, width);
			} finally {
				await Promise.all([owner.close(), guest.close()]);
			}
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
