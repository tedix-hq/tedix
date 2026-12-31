import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import { SESSION_BROKER_LOGIN_ORIGIN } from "@tedix/auth/session-broker";
import type { Page } from "playwright";
import { testOrganizationName } from "./sign-in-limits";

/** The access levels a run may ask for, as the page names them. */
export const accessLevels = {
	minimal: "Minimal",
	"read-only": "Read only",
	"run-tasks": "Run tasks",
	"content-admin": "Custom",
} as const;

/** All that "Custom" chooses here: what setting up a website needs. */
const contentAdminScopes = [
	"mcp:content.admin",
	"mcp:content.read",
	"mcp:content.write",
] as const;

/** Replaces the chosen permissions with the website content ones. */
async function chooseContentAdmin(page: Page) {
	const clear = page.getByRole("button", {
		name: "Clear organization permissions",
		exact: true,
	});
	await clear.waitFor();
	if (await clear.isEnabled()) await clear.click();
	// An earlier approval splits the group into new and already allowed ones.
	const closed = page.getByRole("button", {
		name: /^Content\b/,
		expanded: false,
	});
	while (await closed.count()) await closed.first().click();
	for (const scope of contentAdminScopes) {
		const permission = page.getByRole("checkbox", {
			name: MCP_GRANULAR_CAPABILITY_SCOPES[scope],
			exact: true,
		});
		if (!(await permission.count()))
			throw new Error(`The page does not offer ${scope} for this request.`);
		await permission.click();
	}
}

/**
 * Answers Tedix's own permission page as a person would, for the test
 * organization and nothing else. Every script that answers the page uses this,
 * so none can choose another organization. A changed screen stops it.
 */
export async function answerPermissionPage(
	page: Page,
	accessLevel: string,
	shot: (step: string) => Promise<unknown> = async () => {},
) {
	const { origin, pathname } = new URL(page.url());
	if (origin + pathname !== `${SESSION_BROKER_LOGIN_ORIGIN}/oauth/consent`)
		throw new Error("Only Tedix's own permission page can be answered.");
	const button = (name: string | RegExp) =>
		page.getByRole("button", { name, exact: true });
	await button("Custom").waitFor();
	const level = button(new RegExp(`^${accessLevel}`));
	if (!(await level.count()))
		throw new Error(`The page does not offer ${accessLevel} for this request.`);
	await level.click();
	const custom = accessLevel === accessLevels["content-admin"];
	if (custom) await chooseContentAdmin(page);
	await shot("access");
	await button(/^Choose organizations?$/).click();

	const organization = page.getByText(testOrganizationName, { exact: true });
	// The page may start with an organization chosen, which also shows its name.
	const clear = button("Clear selection");
	await button("Review access").waitFor();
	await organization
		.first()
		.waitFor()
		.catch(() => {
			throw new Error(`The page does not offer ${testOrganizationName}.`);
		});
	if ((await clear.count()) && (await clear.isEnabled())) await clear.click();
	await organization.first().click();
	await shot("organization");
	await button("Review access").click();

	const chosen = await page
		.getByLabel("Selected organizations")
		.innerText()
		.then((text) => text.trim());
	if (chosen !== testOrganizationName)
		throw new Error(`The page did not choose only ${testOrganizationName}.`);
	if (custom) {
		// The review step lists the code of every permission it would approve.
		const codes = await page.locator("li code").allTextContents();
		if (codes.sort().join() !== [...contentAdminScopes].sort().join())
			throw new Error("The page did not choose only website permissions.");
	}
	await shot("review");
	await button("Authorize").click();
}

/**
 * Opens an application's request for access to Tedix, answers the permission
 * page, and follows the browser back to the application. The one-time code in
 * that last address is never read out.
 */
export async function approvePermissionPage(
	page: Page,
	link: URL,
	accessLevel: keyof typeof accessLevels,
	screenshotDir: string,
) {
	await mkdir(screenshotDir, { recursive: true });
	const redirectUri = link.searchParams.get("redirect_uri")!;
	let returned: URL | undefined;
	const back = new Promise<void>((resolve) => {
		page.on("request", (request) => {
			if (!request.isNavigationRequest()) return;
			if (!request.url().startsWith(redirectUri)) return;
			returned = new URL(request.url());
			resolve();
		});
	});
	// The application may not be listening; its address then fails to load.
	await page.goto(link.href, { waitUntil: "commit" }).catch(() => {});
	await Promise.race([
		back,
		page.getByText("Access level", { exact: true }).waitFor(),
	]).catch(() => {
		throw new Error("The link did not lead to Tedix's permission page.");
	});
	const answered = !returned;
	if (answered) {
		await answerPermissionPage(page, accessLevels[accessLevel], (step) =>
			page.screenshot({ path: join(screenshotDir, `permission-${step}.png`) }),
		);
		await Promise.race([back, page.waitForTimeout(45_000)]);
		if (!returned)
			throw new Error("The browser did not return to the application.");
	}
	await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
	return {
		application: link.searchParams.get("client_id"),
		organization: testOrganizationName,
		accessLevel: answered ? accessLevels[accessLevel] : null,
		/** False when an earlier approval already covered this request. */
		permissionPageAnswered: answered,
		accessGranted: returned!.searchParams.has("code"),
		screenshotDir,
	};
}
