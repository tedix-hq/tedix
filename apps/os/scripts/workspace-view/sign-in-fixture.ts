import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import * as z from "zod";
import {
	readBrowserSession,
	type TestInbox,
	withTestEmailSession,
} from "../../dev/test-email-sign-in";
import type { AgentBrowserGateway } from "../../src/auth/agent-browser-gateway";
import { readGateway } from "./gateway";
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
	const email = process.env[variable]?.trim().toLowerCase();
	if (!email)
		throw new Error(
			`Set ${variable} to the designated test account's address.`,
		);
	const gateway: AgentBrowserGateway = {
		service: { fetch: (request) => fetch(request) },
		tenantSlug,
		organizationId: z.string().parse(organizationId),
	};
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
