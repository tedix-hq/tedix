import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod";
import {
	type TestInbox,
	withTestEmailSession,
} from "../../dev/test-email-sign-in";
import type { AgentBrowserGateway } from "../../src/auth/agent-browser-gateway";
import { readGateway } from "./gateway";
import { checkSignedInWork } from "./work-and-chat";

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
	const email = process.env.TEDIX_TEST_SIGNIN_EMAIL?.trim().toLowerCase();
	if (!email)
		throw new Error(
			"Set TEDIX_TEST_SIGNIN_EMAIL to the designated test account's address.",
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
