#!/usr/bin/env bun
/**
 * Live check of the confirmation dialogs for ending MCP sign-ins and turning
 * off an app authorization, run as the designated test account.
 *
 * It signs the test account in headlessly and creates its own disposable test
 * fixtures: an OpenCode MCP sign-in and a Devin app authorization. The test
 * account uses neither client for anything else. Then, in Tedix OS as that
 * account:
 *   1. /account/authorizations: "End this OpenCode sign-in"
 *   2. /admin/organization on the organization's host: "End <test account>'s
 *      sign-in" for a new OpenCode sign-in (a client holds one sign-in, so the
 *      first step's fixture is replaced)
 *   3. /account/authorizations: "Disable Tedix access for Devin"
 * For each it reads the dialog title and consequence, clicks Cancel and shows
 * nothing changed, then confirms and shows that only the selected fixture
 * ended. A request guard refuses any write that does not name a fixture, so
 * the account's other sign-ins and other members' sign-ins are only read.
 *
 * Only for the dedicated test account whose owner allows agents to use it.
 * See docs/engineering/platform/connect-signin-check.md.
 */
import { parseArgs } from "node:util";
import type { Page, Request } from "playwright";
import {
	connectCodeRetry,
	DEVIN_CLIENT,
	discover,
	fail,
	log,
	OPENCODE_CLIENT,
	type SignInOptions,
	type SignInRow,
	type TestClient,
	shot,
	signIn,
	tedixClaims,
	tedixCode,
} from "./lib/test-account-sign-in";

const { values: flags } = parseArgs({
	options: {
		email: { type: "string" },
		"connect-url": {
			type: "string",
			default: "https://connect.mcp.tedix.dev/mcp",
		},
		"account-url": { type: "string", default: "https://os.tedix.dev" },
		"organization-url": {
			type: "string",
			default: "https://tedix.os.tedix.dev",
		},
		"organization-name": { type: "string", default: "Tedix" },
		debug: { type: "boolean", default: false },
		"screenshot-dir": { type: "string" },
	},
});

const options: SignInOptions = {
	email:
		(flags.email ?? process.env.TEDIX_TEST_SIGNIN_EMAIL)?.trim() ||
		fail("set TEDIX_TEST_SIGNIN_EMAIL to the designated test account address"),
	connectUrl: flags["connect-url"] as string,
	organizationName: flags["organization-name"] as string,
	debug: flags.debug as boolean,
	screenshotDir: flags["screenshot-dir"],
};
const accountUrl = flags["account-url"] as string;
const organizationUrl = flags["organization-url"] as string;

const results: string[] = [];
function pass(message: string) {
	results.push(message);
	log(`ok: ${message}`);
}
function expect(condition: boolean, message: string) {
	if (!condition) fail(message);
}

/** The JSON input of an oRPC write request. */
function writeBody(request: Request): Record<string, unknown> {
	const body = request.postDataJSON?.() as {
		json?: Record<string, unknown>;
	} | null;
	return (body?.json ?? body ?? {}) as Record<string, unknown>;
}

/** Collect the write requests a click sends, so Cancel can prove it sent none. */
function watchWrites(page: Page, pathPart: string) {
	const seen: Record<string, unknown>[] = [];
	const listener = (request: Request) => {
		if (request.method() === "POST" && request.url().includes(pathPart))
			seen.push(writeBody(request));
	};
	page.on("request", listener);
	return { seen, stop: () => page.off("request", listener) };
}

/**
 * The test account's membership, read with the agent's own login: it must be
 * an admin. `name` is what the admin list shows (member name, else email).
 */
function testAccountMember(email: string): {
	name: string;
	descopeUserId: string;
} {
	const found = tedixCode(
		`async () => { const o = await platform.get_my_organization({}); const r = await organizations.list_members({ organizationId: o.organization.id, limit: 100 }); const m = r.data.find(x => x.email === ${JSON.stringify(email)}); return m ? { name: m.name ?? null, role: m.role, descopeUserId: m.descopeUserId } : null }`,
	) as { name: string | null; role: string; descopeUserId: string } | null;
	if (!found) return fail(`${email} is not a member of this organization`);
	expect(
		found.role === "admin" || found.role === "owner",
		`${email} is ${found.role}, not an admin`,
	);
	return { name: found.name || email, descopeUserId: found.descopeUserId };
}

async function readDialog(page: Page, expectedTitle: string, expected: string) {
	const dialog = page.getByRole("alertdialog");
	await dialog.waitFor({ timeout: 10_000 });
	const title = (await dialog.getByRole("heading").first().innerText()).trim();
	const text = await dialog.innerText();
	expect(
		title === expectedTitle,
		`dialog title was "${title}", expected "${expectedTitle}"`,
	);
	expect(
		text.includes(expected),
		`dialog "${title}" does not say "${expected}": ${text}`,
	);
	pass(`dialog "${title}" says "${expected}"`);
	return dialog;
}

async function cancelDialog(page: Page, label: string) {
	await page
		.getByRole("alertdialog")
		.getByRole("button", { name: "Cancel" })
		.click();
	await page.getByRole("alertdialog").waitFor({ state: "hidden" });
	await shot(page, options, `${label}-cancelled`);
}

type AccountSignIn = SignInRow & { clientName: string | null };
type Authorization = {
	mcpServerId: string;
	clientId: string;
	status: string;
	clientName: string | null;
};
type MemberSignIn = SignInRow & { descopeUserId: string };

const signInKey = (row: SignInRow) =>
	`${row.mcpServerId} ${row.clientId} ${row.revision}`;
const memberKey = (row: MemberSignIn) =>
	`${row.descopeUserId} ${signInKey(row)}`;

/** Run `action` and return the JSON of the named oRPC reads the page sends meanwhile. */
async function readsDuring<T extends Record<string, unknown>>(
	page: Page,
	procedures: (keyof T & string)[],
	action: () => Promise<unknown>,
): Promise<T> {
	const pending = procedures.map((name) =>
		page
			.waitForResponse(
				(response) =>
					new URL(response.url()).pathname.endsWith(`/${name}`) &&
					response.ok(),
				{ timeout: 45_000 },
			)
			.then(async (response) => [
				name,
				((await response.json()) as { json?: unknown }).json,
			]),
	);
	await action();
	return Object.fromEntries(await Promise.all(pending)) as T;
}

type AccountState = {
	listMcpSignIns: { items: AccountSignIn[] };
	listMcpAuthorizations: { items: Authorization[] };
};
const accountReads: (keyof AccountState)[] = [
	"listMcpSignIns",
	"listMcpAuthorizations",
];

async function main() {
	const { chromium } = await import("playwright");
	const d = await discover(options.connectUrl);
	const member = testAccountMember(options.email);
	const person = member.name;
	pass(`${options.email} is an admin of ${options.organizationName}`);
	const browser = await chromium.launch({ headless: true });
	// This context keeps the Descope session, so Tedix OS opens as the test account.
	const context = await browser.newContext({
		viewport: { width: 1280, height: 900 },
	});
	const accepted = async (token: string) =>
		(await connectCodeRetry(options.connectUrl, token, "async () => 1"))
			.status === 200;
	// Every fixture signs in within `context`: only the first needs an email
	// code, and Descope refuses codes sent in quick succession.
	const fixture = async (
		client: TestClient,
		accessLevel: string,
		label: string,
	) => {
		for (let attempt = 1; attempt <= 2; attempt++) {
			const result = await signIn(context, d, {
				...options,
				client,
				scope:
					client === DEVIN_CLIENT
						? "mcp:apps.read"
						: "mcp:apps.read mcp:apps.write mcp:apps.admin",
				accessLevel,
				label: `${label}-${attempt}`,
			});
			// Using the token makes the grant live.
			const used = await connectCodeRetry(
				options.connectUrl,
				result.accessToken,
				"async () => 1",
			);
			if (used.status === 200) {
				log(`${label}: signed in (consent shown: ${result.choiceShown})`);
				return result;
			}
			// A skipped consent screen with no grant behind it is refused once,
			// and Connect releases that provider consent; the next try asks again.
			log(
				`${label}: Connect refused the sign-in (${used.status}, claims ${tedixClaims(result.accessToken).join(", ")}): ${JSON.stringify(used.body).slice(0, 300)}; trying once more`,
			);
		}
		return fail(`${label}: Connect refused the test account's new sign-in`);
	};
	// Only these may be ended or disabled; the guard refuses every other write.
	const fixtureRevisions = new Set<string>();
	await context.route(
		/\/(revokeMcpSignIn|revokeOrganizationMcpSignIn|disableMcpAuthorization)$/,
		async (route) => {
			const body = writeBody(route.request());
			const allowed = route.request().url().endsWith("/disableMcpAuthorization")
				? body.clientId === DEVIN_CLIENT.id
				: fixtureRevisions.has(body.revision as string);
			if (allowed) return route.continue();
			await route.abort();
			fail(
				`refused a write that does not name a fixture: ${route.request().url()}`,
			);
		},
	);
	try {
		log(`creating disposable fixtures as ${options.email}`);
		const openCode = await fixture(OPENCODE_CLIENT, "All", "fixture-opencode");
		const devin = await fixture(DEVIN_CLIENT, "Read only", "fixture-devin");

		// 1. Account page: end the OpenCode sign-in.
		const accountPage = await context.newPage();
		const loadAccount = () =>
			readsDuring<AccountState>(accountPage, accountReads, async () => {
				const response = await accountPage.goto(
					`${accountUrl}/account/authorizations`,
				);
				expect(
					(response?.status() ?? 0) < 400,
					`/account/authorizations answered HTTP ${response?.status()}`,
				);
				await accountPage
					.getByRole("list", { name: "Agent sign-ins" })
					.waitFor({ timeout: 30_000 });
			});
		const start = await loadAccount();
		pass(`${accountUrl}/account/authorizations opened as ${options.email}`);
		await shot(accountPage, options, "account-before");
		const fixtureOf = (rows: AccountSignIn[], client: TestClient) =>
			rows.filter((row) => row.clientId === client.id);
		const startOpenCode = fixtureOf(
			start.listMcpSignIns.items,
			OPENCODE_CLIENT,
		);
		const startDevin = fixtureOf(start.listMcpSignIns.items, DEVIN_CLIENT);
		expect(
			startOpenCode.length === 1 && startDevin.length === 1,
			`expected one OpenCode and one Devin sign-in, found ${startOpenCode.length} and ${startDevin.length}`,
		);
		for (const row of [...startOpenCode, ...startDevin])
			fixtureRevisions.add(row.revision);
		const others = start.listMcpSignIns.items
			.filter((row) => !fixtureRevisions.has(row.revision))
			.map(signInKey);
		// The fixture clients' own authorizations change during the run.
		const otherApp = (row: Authorization) =>
			row.clientId !== DEVIN_CLIENT.id && row.clientId !== OPENCODE_CLIENT.id;
		const otherApps = start.listMcpAuthorizations.items
			.filter(otherApp)
			.map((row) => `${row.clientId} ${row.mcpServerId} ${row.status}`);
		log(
			`fixtures: OpenCode ${startOpenCode[0]?.revision.slice(0, 8)}, Devin ${startDevin[0]?.revision.slice(0, 8)}; the account's other sign-ins: ${others.length}`,
		);
		const othersIntact = (rows: AccountSignIn[], label: string) => {
			const now = rows.map(signInKey);
			expect(
				others.every((k) => now.includes(k)),
				`${label}: one of the account's other sign-ins ended`,
			);
		};

		const endButton = accountPage.getByRole("button", {
			name: "End this OpenCode sign-in",
			exact: true,
		});
		const disableButton = accountPage.getByRole("button", {
			name: "Disable Tedix access for Devin",
			exact: true,
		});
		expect(
			(await endButton.count()) === 1,
			'expected one button named "End this OpenCode sign-in"',
		);
		pass('the sign-in button is named "End this OpenCode sign-in"');
		expect(
			(await disableButton.count()) === 1,
			'expected one button named "Disable Tedix access for Devin"',
		);
		pass(
			'the app authorization button is named "Disable Tedix access for Devin"',
		);

		let writes = watchWrites(accountPage, "/revokeMcpSignIn");
		await endButton.click();
		await readDialog(
			accountPage,
			"End this OpenCode sign-in?",
			"This installation of OpenCode can no longer use Tedix until you sign in from it again. Your other sign-ins keep working.",
		);
		await shot(accountPage, options, "account-end-dialog");
		await cancelDialog(accountPage, "account-end");
		const afterCancel = await loadAccount();
		expect(
			writes.seen.length === 0 &&
				afterCancel.listMcpSignIns.items.length ===
					start.listMcpSignIns.items.length &&
				(await accepted(openCode.accessToken)),
			"Cancel changed the OpenCode sign-in",
		);
		pass("Cancel sent nothing; the OpenCode sign-in still works");

		await endButton.click();
		await accountPage
			.getByRole("alertdialog")
			.getByRole("button", { name: "End sign-in" })
			.click();
		await accountPage
			.getByText("Ended the OpenCode sign-in")
			.first()
			.waitFor({ timeout: 20_000 });
		await shot(accountPage, options, "account-end-confirmed");
		writes.stop();
		const afterEnd = await loadAccount();
		expect(
			writes.seen.length === 1 &&
				writes.seen[0]?.revision === startOpenCode[0]?.revision,
			"Confirm did not send one request for the OpenCode fixture",
		);
		expect(
			fixtureOf(afterEnd.listMcpSignIns.items, OPENCODE_CLIENT).length === 0 &&
				afterEnd.listMcpSignIns.items.length ===
					start.listMcpSignIns.items.length - 1,
			"Confirm did not end exactly the OpenCode sign-in",
		);
		othersIntact(afterEnd.listMcpSignIns.items, "after ending OpenCode");
		expect(
			!(await accepted(openCode.accessToken)) &&
				(await accepted(devin.accessToken)),
			"after Confirm, the OpenCode token still works or the Devin one stopped",
		);
		pass(
			"Confirm ended only the OpenCode sign-in: its token is refused, Devin and the account's other sign-ins still work",
		);

		// 2. Organization admin page: end a new OpenCode sign-in of the test account.
		const replacement = await fixture(
			OPENCODE_CLIENT,
			"All",
			"fixture-opencode-again",
		);
		const adminPage = await context.newPage();
		type AdminState = {
			listOrganizationMcpSignIns: { items: MemberSignIn[] };
		};
		const loadAdmin = () =>
			readsDuring<AdminState>(
				adminPage,
				["listOrganizationMcpSignIns"],
				async () => {
					const response = await adminPage.goto(
						`${organizationUrl}/admin/organization`,
					);
					expect(
						(response?.status() ?? 0) < 400,
						`/admin/organization answered HTTP ${response?.status()}`,
					);
					await adminPage
						.getByRole("list", { name: "Member sign-ins" })
						.waitFor({ timeout: 45_000 });
				},
			);
		const adminStart = (await loadAdmin()).listOrganizationMcpSignIns.items;
		pass(`${organizationUrl}/admin/organization opened as ${options.email}`);
		const adminFixtures = adminStart.filter(
			(row) =>
				row.clientId === OPENCODE_CLIENT.id &&
				row.descopeUserId === member.descopeUserId,
		);
		expect(
			adminFixtures.length === 1,
			`the admin list shows ${adminFixtures.length} OpenCode sign-ins of the test account`,
		);
		const adminFixture = adminFixtures[0] as MemberSignIn;
		fixtureRevisions.add(adminFixture.revision);
		const otherMembers = adminStart
			.filter((row) => row.revision !== adminFixture.revision)
			.map(memberKey);
		const memberRows = adminPage
			.getByRole("list", { name: "Member sign-ins" })
			.getByRole("listitem");
		const adminButton = memberRows
			.filter({ hasText: "OpenCode" })
			.getByRole("button", { name: `End ${person}'s sign-in`, exact: true });
		expect(
			(await adminButton.count()) === 1,
			`expected one OpenCode row of ${person} in Member sign-ins`,
		);
		await shot(adminPage, options, "admin-before");

		writes = watchWrites(adminPage, "/revokeOrganizationMcpSignIn");
		await adminButton.click();
		await readDialog(
			adminPage,
			`End ${person}'s sign-in?`,
			`${person}'s OpenCode installation can no longer use Tedix until they sign in from it again. Their other sign-ins keep working.`,
		);
		await shot(adminPage, options, "admin-end-dialog");
		await cancelDialog(adminPage, "admin-end");
		const adminAfterCancel = (await loadAdmin()).listOrganizationMcpSignIns
			.items;
		expect(
			writes.seen.length === 0 &&
				adminAfterCancel.map(memberKey).join() ===
					adminStart.map(memberKey).join() &&
				(await accepted(replacement.accessToken)),
			"Cancel changed the member sign-ins",
		);
		pass("Cancel sent nothing; every member sign-in is unchanged");

		await adminButton.click();
		await adminPage
			.getByRole("alertdialog")
			.getByRole("button", { name: "End sign-in" })
			.click();
		await adminPage
			.getByRole("alertdialog")
			.waitFor({ state: "hidden", timeout: 20_000 });
		await shot(adminPage, options, "admin-end-confirmed");
		writes.stop();
		const adminAfter = (await loadAdmin()).listOrganizationMcpSignIns.items;
		expect(
			writes.seen.length === 1 &&
				writes.seen[0]?.revision === adminFixture.revision,
			"Confirm did not send one request for the fixture",
		);
		const adminKeys = adminAfter.map(memberKey);
		expect(
			!adminAfter.some((row) => row.revision === adminFixture.revision) &&
				otherMembers.every((k) => adminKeys.includes(k)) &&
				adminAfter.length === adminStart.length - 1,
			"Confirm did not end exactly the selected member sign-in",
		);
		expect(
			!(await accepted(replacement.accessToken)),
			"the ended OpenCode token still works",
		);
		pass(
			`Confirm ended only the test account's OpenCode sign-in; the other ${otherMembers.length} member sign-in(s) are unchanged`,
		);
		await adminPage.close();

		// 3. Account page: turn off the Devin app authorization.
		await loadAccount();
		writes = watchWrites(accountPage, "/disableMcpAuthorization");
		await disableButton.click();
		await readDialog(
			accountPage,
			"Disable Tedix access for Devin?",
			"Devin can no longer use Tedix for you in any organization. To use it again, reconnect from the app. Sign-in details the app keeps elsewhere are not deleted.",
		);
		await shot(accountPage, options, "account-disable-dialog");
		await cancelDialog(accountPage, "account-disable");
		expect(
			writes.seen.length === 0 && (await accepted(devin.accessToken)),
			"Cancel changed the Devin authorization",
		);
		pass("Cancel sent nothing; Devin still works");

		await disableButton.click();
		await accountPage
			.getByRole("alertdialog")
			.getByRole("button", { name: "Disable access" })
			.click();
		await accountPage
			.getByText("Tedix access disabled for Devin")
			.first()
			.waitFor({ timeout: 20_000 });
		await shot(accountPage, options, "account-disable-confirmed");
		writes.stop();
		const end = await loadAccount();
		await shot(accountPage, options, "account-after");
		expect(
			writes.seen.length === 1 && writes.seen[0]?.clientId === DEVIN_CLIENT.id,
			"Confirm did not send one request for Devin",
		);
		const devinNow = end.listMcpAuthorizations.items.filter(
			(row) => row.clientId === DEVIN_CLIENT.id,
		);
		const appsNow = end.listMcpAuthorizations.items
			.filter(otherApp)
			.map((row) => `${row.clientId} ${row.mcpServerId} ${row.status}`);
		expect(
			devinNow.length > 0 &&
				devinNow.every((row) => row.status === "revoked") &&
				otherApps.every((k) => appsNow.includes(k)),
			`Confirm did not turn off exactly the Devin authorization: Devin ${devinNow.map((row) => row.status).join(",")}; other applications changed: ${otherApps.filter((k) => !appsNow.includes(k)).join("; ") || "none"}`,
		);
		expect(!(await accepted(devin.accessToken)), "the Devin token still works");
		othersIntact(end.listMcpSignIns.items, "at the end");
		const leftovers = end.listMcpSignIns.items.filter(
			(row) => !others.includes(signInKey(row)),
		);
		expect(
			leftovers.length === 0,
			`${leftovers.length} fixture sign-in(s) are still live`,
		);
		pass(
			`Confirm turned off only Devin; ${otherApps.length} other application(s) and the account's ${others.length} other sign-in(s) are unchanged, and no fixture is left`,
		);
		log(`PASS\n${results.map((line) => `  - ${line}`).join("\n")}`);
	} finally {
		await context.close();
		await browser.close();
	}
}

await main();
