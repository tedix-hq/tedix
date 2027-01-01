import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { OsShareLink } from "@tedix/api-contract/schemas/os-share-links";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

async function createPublicLink(owner: Page, filename: string, pinned = false) {
	await owner
		.getByRole("button", { name: `More actions for ${filename}` })
		.click();
	await owner.getByRole("menuitem", { name: "Share…" }).click();
	const share = owner.getByRole("dialog", { name: "Share this file" });
	await share.getByRole("radio", { name: "Anyone with the link" }).click();
	if (pinned) {
		await share.getByRole("button", { name: "More options" }).click();
		await share.getByText("This version", { exact: true }).click();
	}
	const [created] = await Promise.all([
		owner.waitForResponse(
			(response) =>
				response.url().endsWith("/osShares/shares/create") && response.ok(),
		),
		share.getByRole("button", { name: "Create link", exact: true }).click(),
	]);
	const { share: link }: { share: OsShareLink } = (await created.json()).json;
	assert.equal(link.access, "anyone_with_link");
	assert.equal(link.revisionMode, pinned ? "pinned" : "living");
	return { share, link };
}

const png = await readFile(
	new URL("../public/images/tedi-astronaut-waving.png", import.meta.url),
);
const text = Buffer.from("Fictional workshop: meet at the blue table at 10.\n");
const proofDir = process.env.TEDIX_SAMPLE_SHARE_PROOF_DIR;
const server = await startFixtureServer("/outputs", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1440, 375]) {
			const options = {
				viewport: { width, height: 850 },
				isMobile: width === 375,
				hasTouch: width === 375,
				reducedMotion: "reduce" as const,
			};
			const owner = await browser.newPage(options);
			const guest = await browser.newPage(options);
			try {
				for (const page of [owner, guest]) {
					await page.route("**/*", (route) =>
						new URL(route.request().url()).origin === server.origin
							? route.continue()
							: route.abort(),
					);
				}
				const rpc = async (operation: string, json: object) => {
					const response = await owner.request.post(
						`${server.origin}/api/rpc/${operation}`,
						{
							data: { json },
						},
					);
					assert(response.ok(), await response.text());
					return (await response.json()).json;
				};
				const workspaceName = `Fictional workshop ${width}`;
				await rpc("osWorkspaces/workspaces/create", {
					name: workspaceName,
					visibility: "private",
				});
				const picture = `Workshop mascot ${width}.png`;
				const notes = `Workshop notes ${width}.txt`;
				await owner.goto(`${server.origin}/outputs`);
				await owner.getByRole("button", { name: "New", exact: true }).click();
				const chooser = owner.waitForEvent("filechooser");
				await owner
					.getByRole("menuitem", { name: "Upload", exact: true })
					.click();
				await (
					await chooser
				).setFiles([
					{ name: picture, mimeType: "image/png", buffer: png },
					{ name: notes, mimeType: "text/plain", buffer: text },
				]);
				const upload = owner.getByRole("dialog", { name: "Upload files" });
				await upload.getByRole("combobox", { name: "Workspace" }).click();
				await owner
					.getByRole("option", { name: workspaceName, exact: true })
					.click();
				await upload.getByRole("button", { name: "Upload files" }).click();
				await upload.getByText("Uploaded", { exact: true }).last().waitFor();
				await upload
					.getByRole("button", { name: "Close", exact: true })
					.last()
					.click();

				const { share, link } = await createPublicLink(owner, picture);
				await share
					.getByRole("button", { name: "Preview what people see" })
					.click();
				const preview = owner.getByRole("dialog", {
					name: "What people with this link see",
				});
				const previewImage = preview.getByRole("img", { name: picture });
				await previewImage.waitFor();
				assert(
					await previewImage.evaluate((image: HTMLImageElement) =>
						image.decode().then(() => image.naturalWidth > 0),
					),
				);
				await owner.keyboard.press("Escape");
				await preview.waitFor({ state: "hidden" });

				const assertFits = async () => {
					assert(
						await guest.evaluate(
							() => document.documentElement.scrollWidth <= innerWidth,
						),
					);
					assert.deepEqual(await guest.context().cookies(), []);
				};
				const openGuest = async (url: string) => {
					await guest.goto(url);
					await guest.getByText(/You can read/).waitFor();
					const download = guest.getByRole("link", {
						name: "Download file",
						exact: true,
					});
					await download.waitFor();
					await assertFits();
					return download;
				};
				const pictureDownload = await openGuest(link.url);
				const image = guest.getByRole("img", { name: picture });
				assert(
					await image.evaluate((node: HTMLImageElement) =>
						node.decode().then(() => node.naturalWidth > 0),
					),
				);
				if (proofDir)
					await guest.screenshot({
						path: join(proofDir, `picture-${width}.png`),
					});
				const mediaUrl = new URL(
					(await pictureDownload.getAttribute("href"))!,
					server.origin,
				);
				assert.equal(
					(await guest.request.get(`${mediaUrl}?w=640`)).status(),
					200,
				);
				await share.getByRole("button", { name: "Link options" }).click();
				await owner.getByRole("menuitem", { name: "Turn off link" }).click();
				await Promise.all([
					owner.waitForResponse(
						(response) =>
							response.url().endsWith("/osShares/shares/setDisabled") &&
							response.ok(),
					),
					share
						.getByRole("button", { name: "Turn off link", exact: true })
						.click(),
				]);
				assert.equal(
					(await guest.request.get(mediaUrl.toString())).status(),
					404,
				);
				await guest.reload();
				await guest.locator("[data-share-unavailable]").waitFor();
				if (proofDir)
					await guest.screenshot({
						path: join(proofDir, `refused-${width}.png`),
					});
				await owner.keyboard.press("Escape");
				await share.waitFor({ state: "hidden" });

				const pinned = await createPublicLink(owner, notes, true);
				assert(pinned.link.pinnedRevisionId);
				// The current revision no longer carries the upload. The fixed link must
				// still resolve and download the bytes of the revision it originally named.
				const { revision } = await rpc("osWorkspaces/outputs/revise", {
					outputId: pinned.link.resourceId,
					expectedRevisionId: pinned.link.pinnedRevisionId,
					content: {
						kind: "document",
						blocks: [{ type: "paragraph", text: "Later revision" }],
					},
				});
				assert.notEqual(revision.id, pinned.link.pinnedRevisionId);
				const textDownload = await openGuest(pinned.link.url);
				const [download] = await Promise.all([
					guest.waitForEvent("download"),
					textDownload.click(),
				]);
				assert.equal(download.suggestedFilename(), notes);
				assert.deepEqual(await readFile(await download.path()), text);
				if (proofDir)
					await guest.screenshot({ path: join(proofDir, `text-${width}.png`) });
				console.log(
					`PASS ${width}px: owner preview, account-free PNG, disabled page and media URL refused, and pinned text download after the current revision changed`,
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
