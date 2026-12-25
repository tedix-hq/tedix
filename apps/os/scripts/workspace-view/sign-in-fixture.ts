import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import * as z from "zod";
import {
	readBrowserSession,
	type TestInbox,
	withTestEmailSession,
} from "../../dev/test-email-sign-in";
import { checkLaneTestSignInEnv } from "../../../../packages/cli/src/lane-test-signin";
import type { AgentBrowserGateway } from "../../src/auth/agent-browser-gateway";
import { checkSignedInApps } from "./apps-page";
import { readGateway } from "./gateway";
import { checkSignedInLink } from "./open-link";
import { checkSignedInProviders } from "./providers-page";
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
							tedis.list_tedi_email_inbox({ tediId, limit: 10, status: "all" })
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

export async function checkWithTestSignIn(
	osUrl: string,
	tenantSlug: string,
	organizationId: unknown,
	authorization: string,
	id: string,
) {
	return signInAsTestAccount(
		"TEDIX_TEST_SIGNIN_EMAIL",
		osUrl,
		tenantSlug,
		organizationId,
		authorization,
		(page) =>
			checkSignedInWork(
				page,
				osUrl,
				id,
				process.argv[4] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
			),
		// Opening the Work Item signed out leads to the normal /login page.
		new URL(`/work/items/${id}`, osUrl),
	);
}

/** Opens Browse apps and Installed apps at 375x812 as the test account. */
export async function checkAppsWithTestSignIn(
	osUrl: string,
	tenantSlug: string,
	organizationId: unknown,
	authorization: string,
	screenshotDir: string,
) {
	const start = new URL("/apps", osUrl);
	const view = await signInAsTestAccount(
		"TEDIX_TEST_SIGNIN_EMAIL",
		osUrl,
		tenantSlug,
		organizationId,
		authorization,
		(page) => keepFailure(checkSignedInApps(page, osUrl, screenshotDir)),
		start,
	);
	if ("failed" in view) throw new Error(`Apps check failed: ${view.failed}`);
	return view;
}

/** Opens one link on the organization's OS host as the test account. */
export async function checkLinkWithTestSignIn(
	osUrl: string,
	tenantSlug: string,
	organizationId: unknown,
	authorization: string,
	link: URL,
	screenshotDir: string,
) {
	const view = await signInAsTestAccount(
		"TEDIX_TEST_SIGNIN_EMAIL",
		osUrl,
		tenantSlug,
		organizationId,
		authorization,
		(page) => keepFailure(checkSignedInLink(page, link, screenshotDir)),
		// Not every link leads a signed-out browser to /login; Work does.
		new URL("/work", osUrl),
	);
	if ("failed" in view) throw new Error(`Link check failed: ${view.failed}`);
	return view;
}

/** The sign-in wrapper hides errors; keep the page check's own first line. */
const keepFailure = <T>(check: Promise<T>) =>
	check.catch((error: Error) => ({ failed: error.message.split("\n")[0] }));

/**
 * The runner passes the address to Check lanes in their environment. Codex and
 * T3 lanes cannot receive one per run, so there a Check names itself in
 * TEDIX_CHECK_WORK_ID. The runner Mac's Keychain item is read only when Tedix
 * confirms this session holds the running Attempt on that Check.
 */
async function readCheckLaneAddress(
	gateway: AgentBrowserGateway,
	authorization: string,
) {
	const checkId = process.env.TEDIX_CHECK_WORK_ID;
	if (!checkId) return;
	const id = z.uuid().parse(checkId);
	const { workItem, attempts } = z
		.object({
			workItem: z.object({
				metadata: z.looseObject({ reviewStep: z.unknown() }).nullish(),
			}),
			attempts: z.array(
				z.object({
					runtimeState: z.string(),
					externalSessionKey: z.string().nullish(),
				}),
			),
		})
		.parse(
			(
				await readGateway(
					gateway,
					authorization,
					`async () => {
						const id = ${JSON.stringify(id)};
						const { workItem } = await work.get_work_items_by_id({ id });
						const { data } = await work.list_work_item_attempts({ id, limit: 1 });
						return {
							workItem: { metadata: workItem.metadata },
							attempts: data.map(({ runtimeState, externalSessionKey }) =>
								({ runtimeState, externalSessionKey })),
						};
					}`,
				)
			).value,
		);
	const [attempt] = attempts;
	if (
		attempt?.runtimeState !== "running" ||
		attempt.externalSessionKey !== process.env.TEDIX_AGENT_SESSION
	)
		throw new Error(
			"This session does not hold a running Attempt on that Work.",
		);
	return checkLaneTestSignInEnv(workItem)?.TEDIX_TEST_SIGNIN_EMAIL;
}

/**
 * Opens Providers in a fresh browser as the test admin
 * (TEDIX_TEST_SIGNIN_EMAIL) or the test member
 * (TEDIX_TEST_MEMBER_SIGNIN_EMAIL).
 */
export async function checkProvidersWithTestSignIn(
	osUrl: string,
	tenantSlug: string,
	organizationId: unknown,
	authorization: string,
	role: "admin" | "member",
	screenshotDir: string,
) {
	const start = new URL("/account/settings/models", osUrl);
	const view = await signInAsTestAccount(
		role === "admin"
			? "TEDIX_TEST_SIGNIN_EMAIL"
			: "TEDIX_TEST_MEMBER_SIGNIN_EMAIL",
		osUrl,
		tenantSlug,
		organizationId,
		authorization,
		async (page) => {
			// The sign-in wrapper hides errors; keep the page check's own step.
			try {
				return {
					...(await checkSignedInProviders(page, osUrl, screenshotDir, role)),
					signedInSubject: (await readBrowserSession(page, start.origin))
						.subject,
				};
			} catch (error) {
				return { failed: (error as Error).message.split("\n")[0] };
			}
		},
		start,
	);
	if ("failed" in view)
		throw new Error(`Providers check as ${role} failed: ${view.failed}`);
	return view;
}

async function signInAsTestAccount<T>(
	variable: "TEDIX_TEST_SIGNIN_EMAIL" | "TEDIX_TEST_MEMBER_SIGNIN_EMAIL",
	osUrl: string,
	tenantSlug: string,
	organizationId: unknown,
	authorization: string,
	useSession: (page: Page) => Promise<T>,
	start: URL,
) {
	const gateway: AgentBrowserGateway = {
		service: { fetch: (request) => fetch(request) },
		tenantSlug,
		organizationId: z.string().parse(organizationId),
	};
	const email = (
		process.env[variable] ||
		(variable === "TEDIX_TEST_SIGNIN_EMAIL"
			? await readCheckLaneAddress(gateway, authorization)
			: undefined)
	)
		?.trim()
		.toLowerCase();
	if (!email)
		throw new Error(
			`Set ${variable} to the designated test account's address. A Check on a runner Mac can set TEDIX_CHECK_WORK_ID to its own Work ID instead.`,
		);
	// Sign-in lives on the shared OS host, e.g. os.tedix.dev for tedix.os.tedix.dev.
	const login = new URL(
		"/login",
		`https://${new URL(osUrl).host.replace(/^[^.]+\./, "")}`,
	);
	return withTestEmailSession(
		tediMailboxInbox(gateway, authorization, email),
		login,
		useSession,
		start,
	);
}
