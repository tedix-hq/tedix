import assert from "node:assert/strict";
import { chromium, type Locator } from "playwright";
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

const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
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
				await owner
					.getByRole("button", { name: "Share this file", exact: true })
					.click();
				const share = owner.getByRole("dialog", { name: "Share this file" });
				const invite = share.getByRole("form", { name: "Share with a person" });
				await invite.getByText(/No invitations are emailed/).waitFor();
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
