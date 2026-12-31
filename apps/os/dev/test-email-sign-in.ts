import { setTimeout as delay } from "node:timers/promises";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Page,
} from "playwright";
import { IDENTITY_JOURNEY_COPY } from "../src/shared/identity-journey-copy";
import { readOneByOne } from "../../../scripts/lib/single-reads";

// Bun's HTML parser does not load remote content. Keep its types local so
// tooling globals do not change the OS app's DOM types.
declare class HTMLRewriter {
	on(
		selector: string,
		handler: {
			element(element: { getAttribute(name: string): string | null }): void;
		},
	): this;
	transform(response: Response): Response;
}

const loginPath = "/account/organizations";
const statusPath = "/auth/session-broker/status";
const inboxLimit = 50;
const timeout = 30_000;
const mailTimeout = 120_000;

function testOrigin(value: string, label: string): string {
	const url = URL.parse(value);
	const loopback =
		url?.hostname === "localhost" || url?.hostname === "127.0.0.1";
	if (
		!url ||
		(url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
		url.href !== `${url.origin}/` ||
		/(^|\.)tedix\.(dev|tech)\.?$/i.test(url.hostname)
	) {
		throw new Error(`${label} must be an isolated test origin.`);
	}
	return url.origin;
}

export function readTestInboxConfig(env: NodeJS.ProcessEnv) {
	const email = env.TEST_SIGN_IN_EMAIL?.toLowerCase();
	const sender = env.TEST_SIGN_IN_SENDER?.toLowerCase();
	const address = /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
	if (!email || !sender || !address.test(email) || !address.test(sender)) {
		throw new Error("Set TEST_SIGN_IN_EMAIL and TEST_SIGN_IN_SENDER.");
	}
	const authorization = env.TEST_SIGN_IN_MAILPIT_AUTHORIZATION;
	const mailpit = testOrigin(env.TEST_SIGN_IN_MAILPIT_ORIGIN ?? "", "Mailpit");
	if (
		!authorization &&
		!["127.0.0.1", "localhost"].includes(new URL(mailpit).hostname)
	) {
		throw new Error(
			"Remote Mailpit requires TEST_SIGN_IN_MAILPIT_AUTHORIZATION.",
		);
	}
	return {
		mailpit,
		authorization,
		email,
		sender,
	};
}

type Config = ReturnType<typeof readTestInboxConfig>;
type MailAddress = { Address: string };
type MailSummary = { ID: string; To: MailAddress[]; From: MailAddress };
type Mail = MailSummary & { Text: string; HTML: string };

/** Where the test account's sign-in email arrives. */
export interface TestInbox {
	email: string;
	/** IDs of sign-in messages already sent to the test account. */
	list(): Promise<string[]>;
	/** One of those messages; it must still match the test account. */
	read(id: string): Promise<Pick<Mail, "Text" | "HTML">>;
}

async function readInbox<T>(config: Config, path: string): Promise<T> {
	const response = await fetch(new URL(path, config.mailpit), {
		headers: config.authorization
			? { Authorization: config.authorization }
			: {},
		redirect: "error",
		signal: AbortSignal.timeout(5_000),
	});
	if (!response.ok) throw new Error("Mailpit request failed.");
	return response.json() as Promise<T>;
}

function matchesTestAccount(mail: MailSummary, config: Config): boolean {
	return (
		mail.To?.length === 1 &&
		mail.To[0]?.Address.toLowerCase() === config.email &&
		mail.From?.Address.toLowerCase() === config.sender
	);
}

async function listTestMail(config: Config): Promise<string[]> {
	const query = new URLSearchParams({
		query: `to:"${config.email}" from:"${config.sender}"`,
		limit: String(inboxLimit),
	});
	const { messages } = await readInbox<{ messages: MailSummary[] }>(
		config,
		`/api/v1/search?${query}`,
	);
	if (messages.length >= inboxLimit) {
		throw new Error("Use a test inbox with fewer matching messages.");
	}
	return messages
		.filter((mail) => matchesTestAccount(mail, config))
		.map(({ ID }) => ID);
}

async function extractSignInLink(
	mail: Pick<Mail, "Text" | "HTML">,
	signInPage: URL,
): Promise<string> {
	const candidates: string[] = [];
	await new HTMLRewriter()
		.on("a[href]", {
			element(element) {
				const href = element.getAttribute("href");
				if (href)
					candidates.push(href.replace(/&(?:amp|#0*38|#x0*26);/gi, "&"));
			},
		})
		.transform(new Response(mail.HTML ?? ""))
		.text();
	if (!candidates.length) {
		candidates.push(
			...((mail.Text ?? "").match(/https?:\/\/[^\s<>"']+/gi) ?? []),
		);
	}
	const links = new Set<string>();
	for (const candidate of candidates) {
		const link = URL.parse(candidate);
		if (
			link?.origin === signInPage.origin &&
			(link.pathname === loginPath || link.pathname === "/login") &&
			!link.username &&
			!link.password &&
			!link.hash &&
			!link.searchParams.has("outbound") &&
			!link.searchParams.has("desktop") &&
			link.searchParams.getAll("intent").length < 2 &&
			(!link.searchParams.has("intent") ||
				link.searchParams.get("intent") ===
					signInPage.searchParams.get("intent")) &&
			link.searchParams.getAll("descope-login-flow").length === 1 &&
			link.searchParams.get("descope-login-flow") &&
			link.searchParams.getAll("t").length === 1 &&
			link.searchParams.get("t")
		) {
			links.add(link.href);
		}
	}
	if (links.size !== 1) throw new Error("Expected one test sign-in link.");
	return [...links][0]!;
}

export function mailpitInbox(config: Config): TestInbox {
	return {
		email: config.email,
		list: () => listTestMail(config),
		async read(id) {
			if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Unexpected mail ID.");
			const mail = await readInbox<Mail>(config, `/api/v1/message/${id}`);
			if (mail.ID !== id || !matchesTestAccount(mail, config)) {
				throw new Error("Sign-in email did not match the test identity.");
			}
			return mail;
		},
	};
}

async function waitForTestMail(inbox: TestInbox, previous: Set<string>) {
	const deadline = Date.now() + mailTimeout;
	while (Date.now() < deadline) {
		const fresh = (await inbox.list()).filter((id) => !previous.has(id));
		if (fresh.length > 1)
			throw new Error("Multiple new sign-in emails arrived.");
		if (fresh[0]) return inbox.read(fresh[0]);
		await delay(500);
	}
	throw new Error("No new sign-in email arrived.");
}

export async function readBrowserSession(page: Page, origin: string) {
	const response = await page.request.get(new URL(statusPath, origin).href, {
		maxRedirects: 0,
		timeout: 5_000,
	});
	try {
		if (!response.ok() && response.status() !== 401) {
			throw new Error("Broker status is unavailable.");
		}
		return (await response.json()) as {
			authenticated?: boolean;
			subject?: string;
			tenantId?: string;
			user?: { email?: string };
		};
	} finally {
		await response.dispose();
	}
}

/**
 * Descope answers a "HeadlessChrome" browser's email link with E062115 and
 * restarts at the Welcome Screen, even for a verified address. Present the
 * same browser under its ordinary Chrome name.
 */
export async function newOrdinaryContext(browser: Browser) {
	const probe = await browser.newPage();
	const userAgent = (await probe.evaluate(() => navigator.userAgent)).replace(
		"HeadlessChrome/",
		"Chrome/",
	);
	await probe.close();
	return readOneByOne(
		await browser.newContext({ serviceWorkers: "block", userAgent }),
	);
}

/** The invitation link to `tenantId`, or undefined for any other message. */
export function extractInvitationLink(
	text: string,
	origin: string,
	tenantId: string,
) {
	for (const candidate of text.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []) {
		const link = URL.parse(candidate);
		if (
			link?.origin === origin &&
			link.pathname === "/invite" &&
			!link.username &&
			!link.password &&
			["member_id", "tenant_id", "t"].every(
				(name) => link.searchParams.getAll(name).length === 1,
			) &&
			link.searchParams.get("tenant_id") === tenantId
		)
			return link.href;
	}
	return;
}

/**
 * Joins the organization `tenantId` that invited the test account, by opening
 * its newest invitation email in a clean browser. A new account needs this once: until
 * then its membership is only pending and the normal sign-in finds no member.
 */
export async function acceptTestInvitation(
	inbox: TestInbox,
	origin: string,
	tenantId: string,
) {
	let stage = "reading the test account's mailbox";
	try {
		let link: string | undefined;
		for (const id of await inbox.list()) {
			link = extractInvitationLink(
				(await inbox.read(id)).Text,
				origin,
				tenantId,
			);
			if (link) break;
		}
		stage = "looking for an invitation email";
		if (!link) throw new Error("No invitation email.");
		stage = "opening the invitation";
		const browser = await chromium.launch();
		try {
			const page = await (await newOrdinaryContext(browser)).newPage();
			await page.goto(link, { waitUntil: "domcontentloaded", timeout });
			const titles = IDENTITY_JOURNEY_COPY.invitation;
			const deadline = Date.now() + 2 * timeout;
			while (Date.now() < deadline) {
				// Shown only after the membership is saved; signing in comes next.
				if (await page.getByText(titles.joined).count())
					return { joined: true };
				if (await page.getByText(titles.signIn).count()) {
					stage =
						"opening the invitation: its link was already used or expired, so ask for a new invitation";
					throw new Error("Invitation link refused.");
				}
				if (await page.getByText(titles.stopped).count()) {
					stage =
						"opening the invitation: it was withdrawn or could not be checked, so try again, then ask for a new invitation";
					throw new Error("Invitation refused.");
				}
				await delay(500);
			}
			throw new Error("The invitation was not accepted.");
		} finally {
			await browser.close();
		}
	} catch {
		// Playwright errors can contain the invitation link, which signs in.
		throw new Error(`Accepting the test invitation failed while ${stage}.`);
	}
}

/**
 * What the tab with the opened email link shows. Only these known sentences
 * are reported: the page itself can hold the address or the link.
 */
async function shownSignInStep(tab: Page) {
	const steps = [
		[IDENTITY_JOURNEY_COPY.errors.linkExpired, true],
		[IDENTITY_JOURNEY_COPY.errors.flowFailed, true],
		[IDENTITY_JOURNEY_COPY.errors.continuation, true],
		// The form may still arrive after this message.
		[IDENTITY_JOURNEY_COPY.errors.signInStalled, false],
		["Opening sign-in…", false],
		["Finishing sign-in…", false],
		["Opening Tedix…", false],
	] as const;
	const body = await tab
		.locator("body")
		.innerText({ timeout: 2_000 })
		.catch(() => "");
	const step = steps.find(([text]) => body.includes(text));
	return step
		? { text: `the page shows "${step[0]}"`, refused: step[1] }
		: { text: "the page shows no known sign-in step", refused: false };
}

/**
 * Signs a clean browser in as the test account through the normal sign-in
 * form. `start` defaults to `login`; pass a signed-out page that redirects to
 * the form on `login`'s origin to come back to it after sign-in. `prepare` can
 * limit the browser before it opens any page. `kept` is a browser that this
 * run already has open. Its first context holds the sign-in and shows no page;
 * this check gets a clean context of its own with that sign-in, if it holds.
 */
export async function withTestEmailSession<T>(
	inbox: TestInbox,
	login: URL,
	useSession: (page: Page) => Promise<T>,
	start: URL = login,
	prepare?: (context: BrowserContext) => Promise<void>,
	kept?: Browser,
): Promise<T> {
	let stage = "launching the test browser";
	// Descope's error code (e.g. E062115 for an unverified address) is safe to
	// report and names the cause; its messages and URLs stay out of the error.
	let descopeError = "";
	let opened: BrowserContext | undefined;
	// A stopped check must not leave its pages working in a kept browser.
	const stop = async () => {
		await opened?.close().catch(() => {});
		process.exit(1);
	};
	try {
		const browser = kept ?? (await chromium.launch());
		if (kept) process.once("SIGTERM", stop).once("SIGINT", stop);
		try {
			const holder = kept?.contexts()[0];
			const context = await newOrdinaryContext(browser);
			opened = context;
			await prepare?.(context);
			context.on("response", (response) => {
				if (!response.url().endsWith("/v1/flow/next")) return;
				void response
					.json()
					.then((body: { error?: { code?: unknown } | null }) => {
						const code = body?.error?.code;
						if (typeof code === "string" && /^E\d{6}$/.test(code))
							descopeError = ` (Descope ${code})`;
					})
					.catch(() => {});
			});
			const page = await context.newPage();
			page.setDefaultTimeout(timeout);
			const keepSignIn = async () => {
				const cookies = await context.cookies();
				await holder?.clearCookies();
				await holder?.addCookies(cookies);
			};
			const runCheck = async () => {
				stage = "running the signed-in browser check";
				await keepSignIn();
				try {
					return await useSession(page);
				} finally {
					// A read still in flight when the browser closes would
					// otherwise print its request, session cookie included.
					await page.unrouteAll({ behavior: "ignoreErrors" });
					// The site may have renewed the sign-in during the check.
					await keepSignIn().catch(() => {});
				}
			};
			if (holder) {
				stage = "using this run's earlier sign-in";
				await context.addCookies(await holder.cookies());
				const session = await readBrowserSession(page, start.origin);
				if (
					session.authenticated === true &&
					session.user?.email?.toLowerCase() === inbox.email
				)
					return await runCheck();
				await context.clearCookies();
			}
			stage = "checking that the browser is signed out";
			if (
				(await readBrowserSession(page, login.origin)).authenticated !== false
			) {
				throw new Error("Expected a signed-out session.");
			}
			stage = "opening the test sign-in form";
			await page.goto(start.href, {
				waitUntil: "domcontentloaded",
			});
			const email = page.getByLabel("Email address", { exact: true });
			await email.waitFor();
			const signInPage = new URL(page.url());
			if (
				signInPage.origin !== login.origin ||
				(signInPage.pathname !== loginPath &&
					signInPage.pathname !== "/login") ||
				signInPage.searchParams.has("outbound") ||
				signInPage.searchParams.has("desktop")
			) {
				throw new Error("Expected the ordinary test sign-in form.");
			}
			stage = "taking an inbox baseline";
			const previous = new Set(await inbox.list());
			stage = "requesting a test sign-in email";
			await email.fill(inbox.email);
			await page
				.getByRole("button", { name: "Continue with email", exact: true })
				.click();
			stage = "waiting for a new message from the test sender";
			const mail = await waitForTestMail(inbox, previous);
			stage = "validating the email link";
			const link = await extractSignInLink(mail, signInPage);
			stage = "waiting for the email link's page to answer";
			// Use a second tab in the same clean context, like opening the email
			// while the original Descope flow is still waiting.
			const continuation = await context.newPage();
			await continuation.goto(link, { waitUntil: "commit", timeout });
			// The broker finishes the session on the host the sign-in started
			// from, e.g. the organization's host for a signed-out Work page.
			const deadline = Date.now() + 2 * timeout;
			while (Date.now() < deadline) {
				// One slow answer on a busy computer is not the end of the sign-in.
				const session = await readBrowserSession(page, start.origin).catch(
					() => null,
				);
				const shown = await shownSignInStep(continuation);
				stage = `opening the email link: ${shown.text}${session ? "" : "; the session status did not answer"}`;
				if (session?.authenticated === true) {
					if (session.user?.email?.toLowerCase() !== inbox.email) {
						throw new Error("The signed-in identity did not match.");
					}
					return await runCheck();
				}
				if (shown.refused) throw new Error("Tedix refused the sign-in.");
				await delay(500);
			}
			throw new Error("The session never became authenticated.");
		} finally {
			process.off("SIGTERM", stop).off("SIGINT", stop);
			// Leaving a kept browser does not close what this check opened there.
			await opened?.close().catch(() => {});
			await browser.close();
		}
	} catch {
		// Playwright and fetch errors can contain a sign-in URL or a secret.
		throw new Error(`Test sign-in failed while ${stage}${descopeError}.`);
	}
}

if (import.meta.main) {
	try {
		const inbox = readTestInboxConfig(process.env);
		const os = testOrigin(process.env.TEST_SIGN_IN_OS_ORIGIN ?? "", "Tedix OS");
		await withTestEmailSession(
			mailpitInbox(inbox),
			new URL(loginPath, os),
			async () => {},
		);
		console.log("Test email received; the broker verified the test identity.");
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = 1;
	}
}
