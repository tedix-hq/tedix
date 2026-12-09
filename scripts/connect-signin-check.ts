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
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(import.meta.dir, "..");
// A client of its own, so the check never touches the Tedix CLI sign-ins that
// people and agents use. OpenCode's loopback callback needs no running server:
// the browser request that carries the code is read before it is sent.
const TEST_CLIENT_ID =
	"https://os.tedix.dev/.well-known/oauth-client/opencode.json";
const TEST_REDIRECT_URI = "http://127.0.0.1:19876/mcp/oauth/callback";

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
const organizationName = flags["organization-name"] as string;
const scope = flags.scope as string;

const log = (message: string) => console.log(`[signin-check] ${message}`);
const fail = (message: string): never => {
	console.error(`[signin-check] FAIL: ${message}`);
	process.exit(1);
};

const email =
	(flags.email ?? process.env.TEDIX_TEST_SIGNIN_EMAIL)?.trim() ||
	fail("set TEDIX_TEST_SIGNIN_EMAIL to the designated test account address");
const mailboxSlug = email.split("@")[0] ?? "";

function b64url(bytes: Buffer): string {
	return bytes.toString("base64url");
}

/** Run a snippet on the agent's own Connect login to read the test user's mailbox. */
function tedixCode(source: string): unknown {
	const args = [
		"--organization",
		process.env.TEDIX_ORGANIZATION ?? "org_tedix",
		"--workspace",
		process.env.TEDIX_WORKSPACE ?? "connect",
		"code",
		source,
		"--json",
	];
	const run = spawnSync("tedix", args, {
		encoding: "utf8",
		cwd: process.env.HOME,
	});
	if (run.status !== 0) fail(`tedix code failed: ${run.stderr || run.stdout}`);
	return JSON.parse(run.stdout);
}

let mailboxTediId: string | undefined;
function resolveMailboxTedi(): string {
	if (mailboxTediId) return mailboxTediId;
	const list = tedixCode(
		"async () => { const t = await tedis.list_tedis({}); return (t.tedis ?? t.data ?? t).map(x => ({ id: x.id, slug: x.slug })) }",
	) as { id: string; slug: string }[];
	const match = list.find((tedi) => tedi.slug === mailboxSlug);
	if (!match)
		fail(`no tedi with slug "${mailboxSlug}" owns the mailbox ${email}`);
	mailboxTediId = match?.id as string;
	return mailboxTediId;
}

/** Wait for a six-digit Descope code that arrived after `sinceMs`. */
async function readEmailCode(sinceMs: number): Promise<string> {
	const tediId = resolveMailboxTedi();
	for (let attempt = 0; attempt < 24; attempt++) {
		const result = tedixCode(
			`async () => (await tedis.list_tedi_email_inbox({ tediId: ${JSON.stringify(tediId)}, limit: 5, status: "all" })).threads.map(t => ({ at: t.latestMessage?.receivedAt, subject: t.latestMessage?.subject, body: t.latestMessage?.textBody }))`,
		) as { at?: string; subject?: string; body?: string }[];
		for (const message of result) {
			if (!message.at || Date.parse(message.at) < sinceMs - 2000) continue;
			if (
				!/passwordless login|authentication code/i.test(message.subject ?? "")
			)
				continue;
			const code = /\b(\d{6})\b/.exec(message.body ?? "")?.[1];
			if (code) return code;
		}
		await Bun.sleep(5000);
	}
	return fail(
		"no email code arrived in the test user's mailbox within 2 minutes",
	);
}

type Discovery = { authorize: string; token: string };
async function discover(): Promise<Discovery> {
	const origin = new URL(connectUrl).origin;
	const resource = (await (
		await fetch(`${origin}/.well-known/oauth-protected-resource`)
	).json()) as { authorization_servers: string[] };
	const issuer = resource.authorization_servers[0] as string;
	const meta = (await (
		await fetch(`${issuer}/.well-known/oauth-authorization-server`)
	).json()) as { authorization_endpoint: string; token_endpoint: string };
	return { authorize: meta.authorization_endpoint, token: meta.token_endpoint };
}

async function loadPlaywright() {
	const require = createRequire(resolve(REPO_ROOT, "apps/os/package.json"));
	return (await import(
		require.resolve("playwright")
	)) as typeof import("playwright");
}

type Browser = import("playwright").Browser;
type Page = import("playwright").Page;

async function shot(page: Page, name: string) {
	const dir = flags["screenshot-dir"];
	if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
}

/**
 * The consent page is a three-step wizard (permissions, organizations, review).
 * Answer it as a person would: pick an access level, pick the organization,
 * and approve. Each step is read from the page, so a changed screen fails here
 * with its text instead of clicking blindly.
 */
async function answerConsent(page: Page, label: string, accessLevel: string) {
	for (let step = 1; step <= 6; step++) {
		await page.waitForTimeout(1500);
		const text = await page.evaluate(() => document.body.innerText);
		if (flags.debug)
			console.log(`CONSENT STEP ${step}:\n${text.slice(0, 900)}`);
		await shot(page, `${label}-consent-${step}`);
		if (/Access level/i.test(text)) {
			await page
				.getByRole("button", { name: new RegExp(`^${accessLevel}`, "i") })
				.first()
				.click();
			await page.getByRole("button", { name: /choose organizations/i }).click();
		} else if (
			!(await page
				.getByRole("button", {
					name: /^(allow|authorize|approve|grant|confirm)/i,
				})
				.count())
		) {
			const row = page.getByText(organizationName, { exact: true }).first();
			if (!(await row.count()))
				fail(
					`${label}: organization "${organizationName}" is not offered. Screen: ${text.slice(0, 600)}`,
				);
			await row.click();
			await page
				.getByRole("button", { name: /^(review|continue|next)/i })
				.first()
				.click();
		} else {
			await page
				.getByRole("button", {
					name: /^(allow|authorize|approve|grant|confirm|sign in)/i,
				})
				.first()
				.click();
			return;
		}
	}
}

/**
 * One sign-in. Returns the access token and the text of the organization-choice
 * screen the person (here, the agent) answered.
 */
async function signIn(
	browser: Browser,
	d: Discovery,
	label: string,
	accessLevel: string,
): Promise<{ accessToken: string; choiceShown: boolean }> {
	const verifier = b64url(randomBytes(32));
	const challenge = b64url(createHash("sha256").update(verifier).digest());
	const state = b64url(randomBytes(16));
	const url = new URL(d.authorize);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: TEST_CLIENT_ID,
		redirect_uri: TEST_REDIRECT_URI,
		scope,
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: connectUrl,
	}).toString();

	// A fresh context has no Descope session, so every run starts at the email step.
	const context = await browser.newContext();
	const page = await context.newPage();
	let callback: URL | undefined;
	if (flags.debug) {
		page.on("framenavigated", (f) => {
			if (f === page.mainFrame()) console.log("NAV", f.url().slice(0, 160));
		});
		page.on("requestfailed", (r) =>
			console.log("FAILED", r.url().slice(0, 200)),
		);
	}
	// Nothing listens on the loopback redirect; the request itself carries the
	// code, so read it there instead of running a server.
	page.on("request", (request) => {
		if (request.url().startsWith(TEST_REDIRECT_URI))
			callback = new URL(request.url());
	});
	try {
		await page.goto(url.toString());
		await page.getByLabel(/email/i).first().fill(email);
		const requestedAt = Date.now();
		await page.getByRole("button", { name: /continue with email/i }).click();
		await page.locator("#tedix-identity-otp").waitFor({ timeout: 30_000 });
		await shot(page, `${label}-otp`);
		const code = await readEmailCode(requestedAt);
		await page.locator("#tedix-identity-otp").fill(code);
		await page.getByRole("button", { name: /verify code/i }).click();

		// Either the consent page shows the organization choice, or Descope skips
		// it and the flow ends at the callback. The caller judges which is right.
		let choiceShown = false;
		let choiceText = "";
		for (let i = 0; i < 90 && !callback && !choiceShown; i++) {
			await Bun.sleep(500);
			if (callback) break;
			const onConsent = new URL(page.url()).pathname === "/oauth/consent";
			if (!onConsent || (await page.locator("#tedix-identity-otp").count()))
				continue;
			choiceText = await page
				.evaluate(() => document.body.innerText)
				.catch(() => "");
			if (/Signed in as/i.test(choiceText)) choiceShown = true;
		}
		if (choiceShown) await answerConsent(page, label, accessLevel);
		for (let i = 0; i < 60 && !callback; i++) await Bun.sleep(500);
		if (!callback) {
			await shot(page, `${label}-no-callback`);
			const text = await page
				.evaluate(() => document.body.innerText.slice(0, 600))
				.catch(() => "");
			fail(
				`${label}: sign-in never reached the callback (${page.url().slice(0, 120)}): ${text}`,
			);
		}
		const finalCallback = callback as URL;
		const code2 = finalCallback.searchParams.get("code");
		const returnedState = finalCallback.searchParams.get("state");
		if (!code2 || returnedState !== state)
			fail(`${label}: callback had no code or a different state`);
		const response = await fetch(d.token, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: code2 as string,
				redirect_uri: TEST_REDIRECT_URI,
				client_id: TEST_CLIENT_ID,
				code_verifier: verifier,
				resource: connectUrl,
			}),
		});
		const token = (await response.json()) as { access_token?: string };
		if (!token.access_token)
			fail(`${label}: token exchange failed (${response.status})`);
		return { accessToken: token.access_token as string, choiceShown };
	} finally {
		await context.close();
	}
}

/** Run a Code Mode snippet on Connect with a bearer token. */
async function connectCode(
	accessToken: string,
	source: string,
): Promise<{ status: number; body: unknown }> {
	const post = async (body: unknown, session?: string) => {
		const response = await fetch(connectUrl, {
			method: "POST",
			headers: {
				authorization: `Bearer ${accessToken}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...(session ? { "mcp-session-id": session } : {}),
			},
			body: JSON.stringify(body),
		});
		const text = await response.text();
		const data = text.includes("data:")
			? text
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trim())
					.at(-1)
			: text;
		return { response, json: data ? safeJson(data) : undefined, text };
	};
	const init = await post({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "connect-signin-check", version: "1" },
		},
	});
	if (!init.response.ok)
		return { status: init.response.status, body: init.text };
	const session = init.response.headers.get("mcp-session-id") ?? undefined;
	await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
	const call = await post(
		{
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "code", arguments: { code: source } },
		},
		session,
	);
	return { status: call.response.status, body: call.json ?? call.text };
}

/** Connect answers 503 while its tool index refreshes; retry those only. */
async function connectCodeRetry(accessToken: string, source: string) {
	let last = await connectCode(accessToken, source);
	for (let i = 0; i < 8 && last.status === 503; i++) {
		await Bun.sleep(10_000);
		last = await connectCode(accessToken, source);
	}
	return last;
}

function tokenScope(accessToken: string): unknown {
	try {
		return JSON.parse(
			Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString(),
		).scope;
	} catch {
		return undefined;
	}
}

/** Names of the Tedix claims in a token, never their values. */
function tedixClaims(accessToken: string): string[] {
	try {
		const payload = JSON.parse(
			Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString(),
		) as Record<string, unknown>;
		return ["tedixSelectedOrganizations", "tedixConsentRevision", "dci"].filter(
			(name) => name in payload,
		);
	} catch {
		return [];
	}
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function toolText(body: unknown): string {
	const content = (body as { result?: { content?: { text?: string }[] } })
		?.result?.content;
	return (
		content?.map((part) => part.text ?? "").join("") ?? JSON.stringify(body)
	);
}

type SignInRow = {
	clientId: string;
	revision: string;
	mcpServerId: string;
	createdAt: string;
};

async function listSignIns(accessToken: string): Promise<SignInRow[]> {
	const listed = await connectCodeRetry(
		accessToken,
		"async () => await tedix.list_mcp_sign_ins({ args: {} })",
	);
	if (listed.status !== 200)
		fail(`Connect refused the token (${listed.status})`);
	const text = toolText(listed.body);
	const parsed = safeJson(text) as
		| { result?: { items?: SignInRow[] } }
		| string;
	if (typeof parsed === "string" || !parsed.result?.items)
		return fail(`could not list sign-ins: ${text.slice(0, 300)}`);
	return parsed.result.items;
}

async function endSignIns(accessToken: string, rows: SignInRow[]) {
	// The token in hand belongs to the newest sign-in; ending it first would
	// make the token itself refused, so end the older ones before it.
	const oldestFirst = [...rows].sort((a, b) =>
		a.createdAt.localeCompare(b.createdAt),
	);
	for (const row of oldestFirst) {
		const revoked = await connectCodeRetry(
			accessToken,
			`async () => await tedix.revoke_mcp_sign_in({ args: ${JSON.stringify({
				mcpServerId: row.mcpServerId,
				clientId: row.clientId,
				revision: row.revision,
			})} })`,
		);
		const text = toolText(revoked.body);
		if (
			revoked.status !== 200 ||
			/error|insufficient scope/i.test(text.slice(0, 200))
		)
			fail(`ending the sign-in failed: ${text.slice(0, 300)}`);
		log(
			`ended sign-in revision ${row.revision.slice(0, 8)} created ${row.createdAt}`,
		);
		if (flags.debug) console.log(`REVOKE RESULT: ${text.slice(0, 400)}`);
	}
}

async function main() {
	const { chromium } = await loadPlaywright();
	const d = await discover();
	const browser = await chromium.launch({ headless: true });
	try {
		log(`first sign-in as ${email}`);
		const first = await signIn(browser, d, "first", "All");
		log(
			`first sign-in issued a token; organization choice shown: ${first.choiceShown}; Tedix claims: ${tedixClaims(first.accessToken).join(", ") || "none"}`,
		);
		const before = (await listSignIns(first.accessToken)).filter(
			(row) => row.clientId === TEST_CLIENT_ID,
		);
		log(`the test user has ${before.length} live sign-in(s) for this client`);
		if (flags.debug)
			console.log(
				JSON.stringify(
					before.map((r) => [
						r.revision.slice(0, 8),
						r.createdAt,
						(r as any).approvedScopes,
						tokenScope(first.accessToken),
					]),
				),
			);

		// End every sign-in of this client, so the next one is the user's first.
		await endSignIns(first.accessToken, before);
		const afterRevoke = await connectCodeRetry(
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
		const after = await listSignIns(second.accessToken);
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
		await endSignIns(second.accessToken, fresh);
		log(
			"PASS: after ending the only sign-in, signing in again showed the organization choice and ended with a token Connect accepts",
		);
	} finally {
		await browser.close();
	}
}

await main();
