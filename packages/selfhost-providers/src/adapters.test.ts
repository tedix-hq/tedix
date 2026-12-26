import { expect, test } from "vite-plus/test";
import type { AdapterContext } from "./catalog";
import { createEuEmailBinding } from "./email";

test("a redirect is not followed off the approved origin", async () => {
	const init: RequestInit[] = [];
	const context: AdapterContext = {
		catalog: [
			{
				capability: "email",
				origin: "https://email.eu.example.net",
				jurisdiction: "eu",
				evidenceRef: "evidence/1",
				expiresAt: "2027-12-08T00:00:00Z",
				enabled: true,
				resource: "dep",
				credentialRef: "EMAIL_KEY",
			},
		],
		secrets: { EMAIL_KEY: "k" },
		now: () => Date.parse("2026-12-08T00:00:00Z"),
		fetch: (async (_url: URL | string, request?: RequestInit) => {
			init.push(request ?? {});
			return new Response(null, {
				status: 307,
				headers: { location: "https://elsewhere.example.net/v1/send" },
			});
		}) as typeof fetch,
	};
	await expect(
		createEuEmailBinding(context).send({
			from: "sender@example.invalid",
			to: "rcpt@example.invalid",
			subject: "s",
		}),
	).rejects.toThrow("HTTP 307");
	// Workers throws on "error" before sending, so only "manual" works there.
	expect(init.map(({ redirect }) => redirect)).toEqual(["manual"]);
});
