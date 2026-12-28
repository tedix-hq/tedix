import { writeFileSync } from "node:fs";
import { SESSION_BROKER_LOGIN_ORIGIN } from "@tedix/auth/session-broker";
import * as z from "zod";
import { resolveAgentSession } from "./workspace-view/agent-session";
import { testSignIn } from "./workspace-view/sign-in-fixture";

/**
 * Signs Tedix Desktop on a test Mac in as the test admin. Takes the page the
 * app opened in the browser and saves the one-time link that signs the app in.
 * The link works for two minutes, so open it at once; it is never printed.
 */
async function signInDesktopApp() {
	const [opened, file] = process.argv.slice(2);
	const link = URL.parse(opened ?? "");
	if (
		link?.origin !== SESSION_BROKER_LOGIN_ORIGIN ||
		link.pathname !== "/auth/desktop/sign-in" ||
		!link.searchParams.get("key") ||
		!file
	)
		throw new Error(
			"Usage: sign-in-desktop-app.ts <page the app opened> <new file for the link>",
		);
	const { check } = await testSignIn(await resolveAgentSession(), "admin");
	await check("/work", async (page) => {
		await page.goto(link.href, { waitUntil: "domcontentloaded" });
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		const app = z
			.string()
			.regex(/^tedix[a-z-]*:\/\/sign-in\?code=/)
			.parse(
				await page
					.getByRole("link", { name: "Open the Tedix app" })
					.or(page.getByRole("button", { name: "Open the Tedix app" }))
					.getAttribute("href"),
			);
		writeFileSync(file, app, { mode: 0o600, flag: "wx" });
	});
	console.log("Saved. Open it on the test Mac now, then delete the file.");
}

await signInDesktopApp();
