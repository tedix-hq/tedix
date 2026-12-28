import { setTimeout as delay } from "node:timers/promises";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import type { BrowserContext, Page } from "playwright";
import * as z from "zod";
import {
	acceptTestInvitation,
	readBrowserSession,
	type TestInbox,
	withTestEmailSession,
} from "../../dev/test-email-sign-in";
import {
	laneTestSignInEnv,
	TEST_SIGNIN_ENV,
	type TestAccount,
} from "../../../../packages/cli/src/lane-test-signin";
import type { AgentBrowserGateway } from "../../src/auth/agent-browser-gateway";
import type { resolveAgentSession } from "./agent-session";
import {
	checkApprovedWork,
	limitToApprovedPages,
	readApprovedWorkPages,
} from "./approved-work";
import { checkSignedInApps } from "./apps-page";
import { askWorkspace } from "./ask-workspace";
import { readGateway } from "./gateway";
import { joinKeptBrowser } from "./kept-browser";
import { checkMachineAnswers } from "./machine-answers";
import { checkSignedInLink } from "./open-link";
import { checkPaymentBudget } from "./payment-budget";
import { type accessLevels, approvePermissionPage } from "./permission-page";
import { checkSignedInProviders } from "./providers-page";
import {
	limitPage,
	namedTestWorkspaces,
	parsePermissionLink,
	parseTestLink,
	readAdmittedRun,
	testOsUrl,
	withoutAddress,
} from "./sign-in-limits";
import { checkSignedInWork } from "./work-page";

/**
 * The test account's mail arrives in a tedi mailbox. Read it with the agent's
 * own session; the address is matched in the gateway and never printed.
 */
function tediMailboxInbox(
	gateway: AgentBrowserGateway,
	authorization: string,
	email: string,
): TestInbox {
	const message = z.object({
		id: z.string(),
		textBody: z.string().nullish(),
		to: z.array(z.object({ email: z.string() })).nullish(),
	});
	const entries = z.array(z.object({ tediId: z.uuid(), message }));
	const read = async (tediIds: string[] | null) =>
		entries.parse(
			(
				await readGateway(
					gateway,
					authorization,
					`async () => {
						const email = ${JSON.stringify(email)};
						let ids = ${JSON.stringify(tediIds)};
						if (!ids) {
							const listed = await tedis.list_tedis({});
							ids = (listed.tedis ?? listed.data ?? listed).map((tedi) => tedi.id);
						}
						const inboxes = await Promise.all(ids.map((tediId) =>
							tedis.list_tedi_email_inbox({ tediId, limit: 25, status: "all" })
								.then((inbox) => inbox.threads.map((thread) => ({ tediId, message: thread.latestMessage })))
								.catch(() => [])));
						return inboxes.flat().filter(({ message }) =>
							message?.to?.length === 1 && message.to[0].email.toLowerCase() === email);
					}`,
				)
			).value,
		);
	const mail = new Map<string, z.infer<typeof message>>();
	let tediIds: string[] | null = null;
	return {
		email,
		async list() {
			const found = await read(tediIds);
			// After the first read, poll only the mailboxes that receive this mail.
			if (!tediIds && found.length)
				tediIds = [...new Set(found.map(({ tediId }) => tediId))];
			for (const entry of found) mail.set(entry.message.id, entry.message);
			return found.map(({ message }) => message.id);
		},
		async read(id) {
			const found = mail.get(id);
			if (!found) throw new Error("Sign-in email is no longer listed.");
			return { Text: found.textBody ?? "", HTML: "" };
		},
	};
}

/**
 * Prepares one test sign-in for the run that asks for it. Every signed-in
 * check goes through here, so the limits in sign-in-limits.ts hold for all of
 * them: an admitted run, a designated account, and a permitted organization.
 */
export async function testSignIn(
	session: Pick<
		Awaited<ReturnType<typeof resolveAgentSession>>,
		"slug" | "authorization" | "claims"
	>,
	account: TestAccount,
) {
	const { slug, authorization, claims } = session;
	const gateway: AgentBrowserGateway = {
		service: { fetch: (request) => fetch(request) },
		tenantSlug: slug!,
		organizationId: z.string().parse(claims.organizationId),
	};
	const run = await readAdmittedRun(gateway, authorization);
	const named = namedTestWorkspaces(run.brief);
	const variable = TEST_SIGNIN_ENV[account];
	const email = laneTestSignInEnv()?.[variable]?.toLowerCase();
	if (!email)
		throw new Error(
			`This computer has no address for the test ${account}. Whoever looks after it has to add ${variable}.`,
		);
	const inbox = tediMailboxInbox(gateway, authorization, email);
	// Sign-in lives on the shared OS host, e.g. os.tedix.dev for acme.os.tedix.dev.
	const login = new URL(
		"/login",
		`https://${new URL(testOsUrl).host.replace(/^[^.]+\./, "")}`,
	);

	/**
	 * Runs one page check signed in on `osUrl`. The sign-in starts from `path`
	 * and the email link finishes it in a tab of its own, so the page handed to
	 * `useSession` still shows "You're authenticated, you can close this window
	 * now". Each check below opens its own page, because some time a first load.
	 * Looks at the test organization share one browser per run and account, so
	 * only the first one signs in. Other organizations always sign in anew.
	 */
	const check = async <T>(
		path: string,
		useSession: (page: Page) => Promise<T>,
		osUrl = testOsUrl,
		prepare?: (context: BrowserContext) => Promise<void>,
	): Promise<T> => {
		let signedIn = false;
		const attempt = async () => {
			const kept =
				new URL(osUrl).origin === new URL(testOsUrl).origin && !prepare
					? await joinKeptBrowser(run.id, account)
					: undefined;
			return withTestEmailSession(
				inbox,
				login,
				async (page) => {
					signedIn = true;
					await limitPage(page, osUrl, email);
					// The sign-in wrapper hides errors; keep the check's own first line.
					return useSession(page).then(
						(result) => ({ result }),
						(error: Error) => ({ failed: error.message.split("\n")[0] }),
					);
				},
				// A signed-out page on the organization's host leads to /login and
				// back, so the session ends up on that host.
				new URL(path, osUrl),
				prepare,
				kept?.browser,
			).finally(kept?.leave);
		};
		// Runs share two accounts. When two sign in at the same moment, each can
		// see the other's email and stop; wait a different time and ask again.
		const retry = async (error: unknown) => {
			if (signedIn) throw error;
			await delay(5_000 + Math.random() * 15_000);
			return attempt();
		};
		const view = await attempt().catch(retry).catch(retry);
		const safe = withoutAddress(view, email);
		if ("failed" in safe)
			throw new Error(`The signed-in check failed: ${safe.failed}`);
		return safe.result;
	};

	return {
		account,
		/**
		 * For a check of your own; it stays in the test organization and starts
		 * with `path` open. To time a first load, open another page of your own.
		 */
		check: <T>(path: string, useSession: (page: Page) => Promise<T>) =>
			check(path, async (page) => {
				await page.goto(new URL(path, testOsUrl).href, {
					waitUntil: "domcontentloaded",
				});
				return useSession(page);
			}),
		work: (id: string, screenshotDir: string) =>
			check(`/work/items/${id}`, (page) =>
				checkSignedInWork(page, testOsUrl, id, screenshotDir),
			),
		/** Browse apps and Installed apps at 375x812. */
		apps: (screenshotDir: string) =>
			check("/apps", (page) =>
				checkSignedInApps(page, testOsUrl, screenshotDir),
			),
		/** One link in the test organization or a test workspace the Work names. */
		open: (value: string | undefined, screenshotDir: string) => {
			const link = parseTestLink(value, named);
			// Not every link leads a signed-out browser to /login; Work does.
			return check(
				"/work",
				(page) => checkSignedInLink(page, link, screenshotDir),
				link.origin,
			);
		},
		/**
		 * The Work pages of this Check's own organization that a saved decision
		 * approves, and no other page there. It names the CTO test account, which
		 * is the test admin.
		 */
		approvedWork: async (screenshotDir: string) => {
			if (account !== "admin")
				throw new Error("A saved decision covers the test admin only.");
			const osUrl = buildSurfaceUrl("os", slug)!;
			const { decision, pages } = await readApprovedWorkPages(
				gateway,
				authorization,
				run,
				osUrl,
			);
			const links = pages.map(({ link }) => link);
			return check(
				links[0]!.pathname,
				async (page) => ({
					decision,
					pages: await checkApprovedWork(page.context(), pages, screenshotDir),
				}),
				osUrl,
				(context) => limitToApprovedPages(context, links),
			);
		},
		/** Tedix's permission page for one application; test organization only. */
		permissionPage: (
			value: string | undefined,
			accessLevel: keyof typeof accessLevels,
			screenshotDir: string,
		) => {
			const link = parsePermissionLink(value);
			return check("/work", (page) =>
				approvePermissionPage(page, link, accessLevel, screenshotDir),
			);
		},
		/** One question in a new chat of a test workspace. */
		ask: (workspaceId: string, question: string, screenshotDir: string) => {
			const osUrl = named.get(workspaceId) ?? testOsUrl;
			return check(
				"/work",
				(page) =>
					askWorkspace(page, osUrl, workspaceId, question, screenshotDir),
				osUrl,
			);
		},
		providers: (screenshotDir: string) =>
			check("/account/settings/models", async (page) => ({
				...(await checkSignedInProviders(
					page,
					testOsUrl,
					screenshotDir,
					account,
				)),
				signedInSubject: (
					await readBrowserSession(page, new URL(testOsUrl).origin)
				).subject,
			})),
		/** Set and disable one budget in Payments; test organization only. */
		paymentsBudget: (screenshotDir: string) =>
			check("/work", async (page) => {
				const session = await readBrowserSession(
					page,
					new URL(testOsUrl).origin,
				);
				return {
					...(await checkPaymentBudget(page, testOsUrl, screenshotDir)),
					tenantId: session.tenantId,
					signedInSubject: session.subject,
				};
			}),
		/** Which computer answers Tedix confirms. */
		machineAnswers: () =>
			check("/work", async (page) => {
				const session = await readBrowserSession(
					page,
					new URL(testOsUrl).origin,
				);
				if (!session.authenticated)
					throw new Error("The browser was not signed in on the OS host.");
				return {
					...(await checkMachineAnswers(page, testOsUrl)),
					tenantId: session.tenantId,
					signedInSubject: session.subject,
				};
			}),
		/**
		 * Accepts the account's invitation to the test organization, once,
		 * before its first sign-in. Invitation emails do not name their
		 * organization, so the test admin's own session there supplies its ID.
		 */
		acceptInvitation: async () => {
			const admin = await testSignIn(session, "admin");
			const { tenantId } = await admin.check("/work", (page) =>
				readBrowserSession(page, new URL(testOsUrl).origin),
			);
			return acceptTestInvitation(
				inbox,
				login.origin,
				z.string().min(1).parse(tenantId),
			);
		},
	};
}
