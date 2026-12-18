/**
 * Shared steps for headless checks that sign the designated test account in.
 *
 * The browser opens the real Descope authorization flow and the Tedix OS
 * consent page; the email code is read from the test account's tedi mailbox
 * with the agent's own Connect login. Tokens stay in memory.
 *
 * Only for a dedicated test account whose owner allows agents to use it. Never
 * point it at a real person's account: the sign-in and consent belong to them.
 *
 * See docs/engineering/platform/connect-signin-check.md.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { BrowserContext, Page } from "playwright";

/** A public CIMD client whose loopback redirect the check reads without a server. */
export type TestClient = { id: string; name: string; redirectUri: string };

export const OPENCODE_CLIENT: TestClient = {
	id: "https://os.tedix.dev/.well-known/oauth-client/opencode.json",
	name: "OpenCode",
	redirectUri: "http://127.0.0.1:19876/mcp/oauth/callback",
};

export const DEVIN_CLIENT: TestClient = {
	id: "https://os.tedix.dev/.well-known/oauth-client/devin.json",
	name: "Devin",
	redirectUri: "http://localhost:8765/callback",
};

export const log = (message: string) =>
	console.log(`[signin-check] ${message}`);

export const fail = (message: string): never => {
	console.error(`[signin-check] FAIL: ${message}`);
	process.exit(1);
};

export type SignInOptions = {
	email: string;
	connectUrl: string;
	organizationName: string;
	debug: boolean;
	screenshotDir?: string;
};

/** Run a snippet on the agent's own Connect login. */
export function tedixCode(source: string): unknown {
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

const mailboxTedis = new Map<string, string>();
function resolveMailboxTedi(email: string): string {
	const slug = email.split("@")[0] ?? "";
	const known = mailboxTedis.get(slug);
	if (known) return known;
	const list = tedixCode(
		"async () => { const t = await tedis.list_tedis({}); return (t.tedis ?? t.data ?? t).map(x => ({ id: x.id, slug: x.slug })) }",
	) as { id: string; slug: string }[];
	const match = list.find((tedi) => tedi.slug === slug);
	if (!match)
		return fail(`no tedi with slug "${slug}" owns the mailbox ${email}`);
	mailboxTedis.set(slug, match.id);
	return match.id;
}

/** Wait for a six-digit Descope code that arrived after `sinceMs`. */
async function readEmailCode(email: string, sinceMs: number): Promise<string> {
	const tediId = resolveMailboxTedi(email);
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

export type Discovery = { authorize: string; token: string };
export async function discover(connectUrl: string): Promise<Discovery> {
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

export async function shot(
	page: Page,
	options: Pick<SignInOptions, "screenshotDir">,
	name: string,
) {
	if (options.screenshotDir)
		await page.screenshot({
			path: `${options.screenshotDir}/${name}.png`,
			fullPage: true,
		});
}

/**
 * The consent page is a three-step wizard (permissions, organizations, review).
 * Answer it as a person would: pick an access level, pick the organization,
 * and approve. Each step is read from the page, so a changed screen fails here
 * with its text instead of clicking blindly.
 */
async function answerConsent(
	page: Page,
	options: SignInOptions,
	label: string,
	accessLevel: string,
) {
	for (let step = 1; step <= 20; step++) {
		await page.waitForTimeout(1500);
		const text = await page.locator("body").innerText();
		if (options.debug)
			console.log(`CONSENT STEP ${step}:\n${text.slice(0, 900)}`);
		await shot(page, options, `${label}-consent-${step}`);
		// The permissions step loads its choices after the heading appears.
		if (/Choose permissions/i.test(text) && !/Access level/i.test(text))
			continue;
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
			const row = page
				.getByText(options.organizationName, { exact: true })
				.first();
			if (!(await row.count()))
				fail(
					`${label}: organization "${options.organizationName}" is not offered. Screen: ${text.slice(0, 600)}`,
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
 * One OAuth sign-in of `client` in `context`. A context without a Descope
 * session starts at the email step; one that has a session goes straight to
 * the consent screen. Returns the access token and whether the organization
 * choice was shown.
 */
export async function signIn(
	context: BrowserContext,
	d: Discovery,
	options: SignInOptions & {
		client: TestClient;
		scope: string;
		accessLevel: string;
		label: string;
	},
): Promise<{ accessToken: string; choiceShown: boolean }> {
	const { client, label } = options;
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest();
	const state = randomBytes(16).toString("base64url");
	const url = new URL(d.authorize);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: client.id,
		redirect_uri: client.redirectUri,
		scope: options.scope,
		state,
		code_challenge: challenge.toString("base64url"),
		code_challenge_method: "S256",
		resource: options.connectUrl,
	}).toString();

	const page = await context.newPage();
	let callback: URL | undefined;
	if (options.debug) {
		page.on("framenavigated", (f) => {
			if (f === page.mainFrame()) console.log("NAV", f.url().slice(0, 160));
		});
	}
	// Nothing listens on the loopback redirect; the request itself carries the
	// code, so read it there instead of running a server.
	page.on("request", (request) => {
		if (request.url().startsWith(client.redirectUri))
			callback = new URL(request.url());
	});
	try {
		await page.goto(url.toString());
		const emailField = page.getByLabel(/email/i).first();
		const signedIn = page.getByText(/Signed in as/i).first();
		await Promise.race([
			emailField.waitFor({ timeout: 30_000 }),
			signedIn.waitFor({ timeout: 30_000 }),
		]).catch(() => undefined);
		await shot(page, options, `${label}-start`);
		if (!callback && !(await signedIn.count())) {
			await emailField.fill(options.email);
			const requestedAt = Date.now();
			await page.getByRole("button", { name: /continue with email/i }).click();
			await page
				.locator("#tedix-identity-otp")
				.waitFor({ timeout: 30_000 })
				.catch(async () => {
					await shot(page, options, `${label}-no-otp`);
					const text = await page.locator("body").innerText();
					fail(`${label}: no email code field: ${text.slice(0, 600)}`);
				});
			await shot(page, options, `${label}-otp`);
			const code = await readEmailCode(options.email, requestedAt);
			await page.locator("#tedix-identity-otp").fill(code);
			await page.getByRole("button", { name: /verify code/i }).click();
		}

		// Either the consent page shows the organization choice, or Descope skips
		// it and the flow ends at the callback. The caller judges which is right.
		let choiceShown = false;
		for (let i = 0; i < 90 && !callback && !choiceShown; i++) {
			await Bun.sleep(500);
			if (callback) break;
			const onConsent = new URL(page.url()).pathname === "/oauth/consent";
			if (!onConsent || (await page.locator("#tedix-identity-otp").count()))
				continue;
			const text = await page
				.locator("body")
				.innerText()
				.catch(() => "");
			if (/Signed in as/i.test(text)) choiceShown = true;
		}
		if (choiceShown)
			await answerConsent(page, options, label, options.accessLevel);
		for (let i = 0; i < 60 && !callback; i++) await Bun.sleep(500);
		if (!callback) {
			await shot(page, options, `${label}-no-callback`);
			const text = await page
				.locator("body")
				.innerText()
				.then((text) => text.slice(0, 600))
				.catch(() => "");
			fail(
				`${label}: sign-in never reached the callback (${page.url().slice(0, 120)}): ${text}`,
			);
		}
		const finalCallback = callback as URL;
		const code = finalCallback.searchParams.get("code");
		if (!code || finalCallback.searchParams.get("state") !== state)
			fail(`${label}: callback had no code or a different state`);
		const response = await fetch(d.token, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: code as string,
				redirect_uri: client.redirectUri,
				client_id: client.id,
				code_verifier: verifier,
				resource: options.connectUrl,
			}),
		});
		const token = (await response.json()) as { access_token?: string };
		if (!token.access_token)
			fail(`${label}: token exchange failed (${response.status})`);
		return { accessToken: token.access_token as string, choiceShown };
	} finally {
		await page.close();
	}
}

/**
 * Sign the test account in to Descope in `context` with the email code on the
 * consent page, and leave before consent: no sign-in or grant is created.
 * Tedix OS then opens as the test account in the same context.
 */
export async function signInWithoutConsent(
	context: BrowserContext,
	d: Discovery,
	options: SignInOptions,
) {
	const url = new URL(d.authorize);
	url.search = new URLSearchParams({
		response_type: "code",
		client_id: OPENCODE_CLIENT.id,
		redirect_uri: OPENCODE_CLIENT.redirectUri,
		scope: "mcp:apps.read",
		state: randomBytes(16).toString("base64url"),
		code_challenge: createHash("sha256")
			.update(randomBytes(32).toString("base64url"))
			.digest()
			.toString("base64url"),
		code_challenge_method: "S256",
		resource: options.connectUrl,
	}).toString();
	const page = await context.newPage();
	// Nothing listens on the loopback redirect; never follow it.
	await page.route(`${OPENCODE_CLIENT.redirectUri}**`, (route) =>
		route.abort(),
	);
	try {
		await page.goto(url.toString());
		const emailField = page.getByLabel(/email/i).first();
		await emailField.waitFor({ timeout: 30_000 });
		await emailField.fill(options.email);
		const requestedAt = Date.now();
		await page.getByRole("button", { name: /continue with email/i }).click();
		const otp = page.locator("#tedix-identity-otp");
		await otp.waitFor({ timeout: 30_000 }).catch(async () => {
			await shot(page, options, "sign-in-no-otp");
			fail(
				`no email code field: ${(await page.locator("body").innerText()).slice(0, 600)}`,
			);
		});
		await otp.fill(await readEmailCode(options.email, requestedAt));
		await page.getByRole("button", { name: /verify code/i }).click();
		await page
			.getByText(/Signed in as/i)
			.first()
			.waitFor({ timeout: 45_000 })
			.catch(async () => {
				await shot(page, options, "sign-in-no-session");
				fail(
					`code accepted but no signed-in consent page: ${(await page.locator("body").innerText()).slice(0, 600)}`,
				);
			});
	} finally {
		await page.close();
	}
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

/** Run a Code Mode snippet on Connect with a bearer token. */
async function connectCode(
	connectUrl: string,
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
			clientInfo: { name: "test-account-sign-in", version: "1" },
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
export async function connectCodeRetry(
	connectUrl: string,
	accessToken: string,
	source: string,
) {
	let last = await connectCode(connectUrl, accessToken, source);
	for (let i = 0; i < 8 && last.status === 503; i++) {
		await Bun.sleep(10_000);
		last = await connectCode(connectUrl, accessToken, source);
	}
	return last;
}

export function toolText(body: unknown): string {
	const content = (body as { result?: { content?: { text?: string }[] } })
		?.result?.content;
	return (
		content?.map((part) => part.text ?? "").join("") ?? JSON.stringify(body)
	);
}

/** Names of the Tedix claims in a token, never their values. */
export function tedixClaims(accessToken: string): string[] {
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

export type SignInRow = {
	clientId: string;
	revision: string;
	mcpServerId: string;
	createdAt: string;
};

/** The test account's own live sign-ins, read with one of its tokens. */
export async function listSignIns(
	connectUrl: string,
	accessToken: string,
): Promise<SignInRow[]> {
	const listed = await connectCodeRetry(
		connectUrl,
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

/** End the given sign-ins, oldest first, so the token in hand stays valid longest. */
export async function endSignIns(
	connectUrl: string,
	accessToken: string,
	rows: SignInRow[],
	debug = false,
) {
	const oldestFirst = [...rows].sort((a, b) =>
		a.createdAt.localeCompare(b.createdAt),
	);
	for (const row of oldestFirst) {
		const revoked = await connectCodeRetry(
			connectUrl,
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
		if (debug) console.log(`REVOKE RESULT: ${text.slice(0, 400)}`);
	}
}
