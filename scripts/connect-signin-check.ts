#!/usr/bin/env bun
/**
 * Headless Connect sign-in check for a designated test user.
 *
 * Signs the test user in to Connect without a person: a headless browser opens
 * the real Descope authorization flow and Tedix OS consent page, the email code
 * is read from the test user's tedi mailbox, and the organization-choice screen
 * is answered with the organization named by --organization-name. Then it ends
 * that sign-in, signs in again, and checks that the organization choice is
 * shown again and that the new token works on Connect.
 *
 * Only for a dedicated test account whose owner allows agents to use it. Never
 * point it at a real person's account: the sign-in and consent belong to them.
 * The script writes no Tedix CLI credentials and keeps tokens in memory.
 *
 * See docs/engineering/platform/connect-signin-check.md.
 */
import { parseArgs } from "node:util";
import {
	discover,
	endSignIns,
	fail,
	listSignIns,
	log,
	OPENCODE_CLIENT,
	type SignInOptions,
	connectCodeRetry,
	signIn as signInWith,
	tedixClaims,
} from "./lib/test-account-sign-in";
import type { Browser } from "playwright";

// A client of its own, so the check never touches the Tedix CLI sign-ins that
// people and agents use.
const TEST_CLIENT_ID = OPENCODE_CLIENT.id;

const { values: flags } = parseArgs({
	options: {
		email: { type: "string" },
		"connect-url": {
			type: "string",
			default: "https://connect.mcp.tedix.dev/mcp",
		},
		"organization-name": { type: "string", default: "Tedix" },
		scope: {
			type: "string",
			default: "mcp:apps.read mcp:apps.write mcp:apps.admin",
		},
		debug: { type: "boolean", default: false },
		"screenshot-dir": { type: "string" },
	},
});

const connectUrl = flags["connect-url"] as string;
const options: SignInOptions = {
	email:
		(flags.email ?? process.env.TEDIX_TEST_SIGNIN_EMAIL)?.trim() ||
		fail("set TEDIX_TEST_SIGNIN_EMAIL to the designated test account address"),
	connectUrl,
	organizationName: flags["organization-name"] as string,
	debug: flags.debug as boolean,
	screenshotDir: flags["screenshot-dir"],
};

type Discovery = Awaited<ReturnType<typeof discover>>;

/** One sign-in in a fresh context, so there is no Descope session. */
async function signIn(
	browser: Browser,
	d: Discovery,
	label: string,
	accessLevel: string,
) {
	const context = await browser.newContext();
	try {
		return await signInWith(context, d, {
			...options,
			client: OPENCODE_CLIENT,
			scope: flags.scope as string,
			accessLevel,
			label,
		});
	} finally {
		await context.close();
	}
}

async function main() {
	const { chromium } = await import("playwright");
	const d = await discover(connectUrl);
	const browser = await chromium.launch({ headless: true });
	try {
		log(`first sign-in as ${options.email}`);
		const first = await signIn(browser, d, "first", "All");
		log(
			`first sign-in issued a token; organization choice shown: ${first.choiceShown}; Tedix claims: ${tedixClaims(first.accessToken).join(", ") || "none"}`,
		);
		const before = (await listSignIns(connectUrl, first.accessToken)).filter(
			(row) => row.clientId === TEST_CLIENT_ID,
		);
		log(`the test user has ${before.length} live sign-in(s) for this client`);

		// End every sign-in of this client, so the next one is the user's first.
		await endSignIns(connectUrl, first.accessToken, before, options.debug);
		const afterRevoke = await connectCodeRetry(
			connectUrl,
			first.accessToken,
			"async () => 1",
		);
		log(`the ended sign-in's token now gets status ${afterRevoke.status}`);

		log("second sign-in (after ending the only sign-in)");
		const second = await signIn(browser, d, "second", "All");
		const claims = tedixClaims(second.accessToken);
		log(
			`second sign-in: organization choice shown: ${second.choiceShown}; Tedix claims: ${claims.join(", ") || "none"}`,
		);
		const after = await listSignIns(connectUrl, second.accessToken);
		const fresh = after.filter((row) => row.clientId === TEST_CLIENT_ID);
		log(
			`Connect accepted the new token; the user has ${fresh.length} live sign-in(s) for this client`,
		);

		const ok =
			second.choiceShown &&
			claims.includes("tedixSelectedOrganizations") &&
			fresh.length > 0;
		if (!ok)
			fail(
				`expected the organization choice, a token with tedixSelectedOrganizations and a new sign-in; got choice=${second.choiceShown}, claims=${claims.join(",")}, sign-ins=${fresh.length}`,
			);
		// Leave the test user signed out, so the next run starts from the same place.
		await endSignIns(connectUrl, second.accessToken, fresh, options.debug);
		log(
			"PASS: after ending the only sign-in, signing in again showed the organization choice and ended with a token Connect accepts",
		);
	} finally {
		await browser.close();
	}
}

await main();
