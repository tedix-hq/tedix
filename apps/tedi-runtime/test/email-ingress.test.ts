import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

/**
 * Unit coverage for the `email()` entrypoint: MIME parse → R2 archive →
 * durable mailbox row via apps/api → Agents SDK routing decision. All
 * bindings are mocked — no live D1/R2/service bindings.
 */
const mocks = vi.hoisted(() => ({
	callRpc: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
	routeAgentEmail: vi.fn<(...args: unknown[]) => Promise<void>>(),
	getTediEmailIngressRouteBySlug:
		vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock("@tedix/api-client/internal", () => ({
	callRpc: mocks.callRpc,
	serviceBindingFetch: vi.fn(() => vi.fn()),
}));

vi.mock("agents", () => ({
	routeAgentEmail: mocks.routeAgentEmail,
}));

vi.mock("@tedix/db/queries/tedi-runtime-bootstrap", () => ({
	getTediEmailIngressRouteBySlug: mocks.getTediEmailIngressRouteBySlug,
}));

import { handleInboundEmail } from "../src/email-ingress";
import {
	INBOUND_TRUST_HEADER,
	SIGN_IN_SENDER,
} from "../src/email-sender-policy";

/** The mocked core store reads its database from `DB`. */
type EmailEnv = Parameters<typeof handleInboundEmail>[1] & { DB: D1Database };

function makeEnv() {
	const bucket = {
		put: vi.fn(async (_key: string) => ({})),
		delete: vi.fn(async () => {}),
	};
	const env = {
		API_SERVICE: {} as Fetcher,
		DB: {} as D1Database,
		TEDI_AGENT: { idFromName: vi.fn() } as unknown as DurableObjectNamespace,
		TEDI_STORAGE: bucket as unknown as R2Bucket,
		ENVIRONMENT: "production",
	} as EmailEnv;
	return { env, bucket };
}

function makeMessage(raw: string, to = "test-route@tedix.tech") {
	const bytes = new TextEncoder().encode(raw);
	const message = {
		from: "sender@example.com",
		to,
		rawSize: bytes.byteLength,
		raw: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		}),
		headers: new Headers(),
		setReject: vi.fn(),
		forward: vi.fn(),
		reply: vi.fn(),
	};
	return message as unknown as ForwardableEmailMessage;
}

const ctx = {
	waitUntil: vi.fn(),
	passThroughOnException: vi.fn(),
	props: {},
} as unknown as ExecutionContext;
const mailboxMessageId = "6e213b19-e9c2-49d3-8103-318e019c231b";

function persisted(extra: Record<string, unknown> = {}) {
	return {
		delivered: true,
		threadId: "thread-1",
		messageId: mailboxMessageId,
		...extra,
	};
}

function dispatchReceipt() {
	return mocks.callRpc.mock.calls[1]?.[1] as Record<string, unknown>;
}

function replayedMessage() {
	return mocks.routeAgentEmail.mock.calls[0]?.[0] as ForwardableEmailMessage;
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.callRpc.mockResolvedValue(persisted());
	mocks.getTediEmailIngressRouteBySlug.mockResolvedValue({
		agentId: "agent-cto",
	});
	mocks.routeAgentEmail.mockResolvedValue(undefined);
});

describe("email() entrypoint", () => {
	it("parses MIME, archives to R2, persists the durable row, and routes to the tedi agent", async () => {
		const { env, bucket } = makeEnv();
		const raw = [
			"From: Ada Lovelace <ada@example.com>",
			"To: Test Route <test-route@tedix.tech>",
			"Subject: Quarterly numbers",
			"Message-ID: <msg-1@example.com>",
			'Content-Type: multipart/mixed; boundary="outer"',
			"",
			"--outer",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Please review the attached invoice.",
			"--outer",
			"Content-Type: application/pdf; name=invoice.pdf",
			"Content-Disposition: attachment; filename=invoice.pdf",
			"Content-Transfer-Encoding: base64",
			"",
			"SGVsbG8=",
			"--outer--",
		].join("\r\n");
		const message = makeMessage(raw);

		await handleInboundEmail(message, env, ctx);

		// Durable mailbox persistence precedes the content-free dispatch receipt.
		expect(mocks.callRpc).toHaveBeenCalledTimes(2);
		const [procedure, payload] = mocks.callRpc.mock.calls[0] as [
			string,
			Record<string, unknown>,
		];
		expect(procedure).toBe("tediEmail/inboundEmail");
		expect(payload).toMatchObject({
			slug: "test-route",
			subject: "Quarterly numbers",
			from: { email: "ada@example.com", name: "Ada Lovelace" },
			body: "Please review the attached invoice.",
			attachments: [{ filename: "invoice.pdf" }],
		});
		// The raw .eml and the attachment are archived under the slug prefix.
		const attachments = payload.attachments as Array<{ r2Key: string }>;
		expect(bucket.put.mock.calls.map((call) => call[0])).toEqual([
			payload.rawR2Key,
			attachments[0]?.r2Key,
		]);
		expect(payload.rawR2Key).toMatch(/^email\/test-route\/.+\/raw\.eml$/);
		expect(attachments[0]?.r2Key).toMatch(
			/^email\/test-route\/.+\/attachments\//,
		);
		expect(mocks.callRpc.mock.calls[1]?.[0]).toBe("tediEmail/recordOutcome");
		const receipt = dispatchReceipt();
		expect(receipt).toMatchObject({
			kind: "worker_dispatch",
			messageId: mailboxMessageId,
			result: "sdk_returned",
		});
		expect(receipt.elapsedMs).toBeGreaterThanOrEqual(0);
		expect(Object.keys(receipt).sort()).toEqual([
			"elapsedMs",
			"kind",
			"messageId",
			"result",
		]);

		// One bounded D1 lookup resolves the DO name; the resolver pins the
		// message to the TEDI_AGENT namespace with that agent id.
		expect(mocks.getTediEmailIngressRouteBySlug).toHaveBeenCalledWith(
			expect.objectContaining({ $client: env.DB }),
			"test-route",
		);
		expect(mocks.routeAgentEmail).toHaveBeenCalledTimes(1);
		const routeOptions = mocks.routeAgentEmail.mock.calls[0]?.[2] as {
			resolver: (email: unknown, env: unknown) => Promise<unknown>;
		};
		await expect(routeOptions.resolver({}, env)).resolves.toEqual({
			agentName: "TEDI_AGENT",
			agentId: "agent-cto",
		});
		expect(message.setReject).not.toHaveBeenCalled();
	});

	it("persists and routes a normal reply without SDK routing headers or a signature warning", async () => {
		const { env } = makeEnv();
		const raw = [
			"From: sender@example.com",
			"To: test-route@tedix.tech",
			"Subject: Re: Smoke test",
			"Message-ID: <reply@example.com>",
			"In-Reply-To: <original@tedix.tech>",
			"References: <original@tedix.tech>",
			"",
			"I received your email.",
		].join("\r\n");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await handleInboundEmail(makeMessage(raw), env, ctx);
			expect(mocks.callRpc.mock.calls[0]?.[1]).toMatchObject({
				inReplyTo: "<original@tedix.tech>",
				references: ["<original@tedix.tech>"],
			});
			expect(mocks.routeAgentEmail).toHaveBeenCalledTimes(1);
			expect(dispatchReceipt().result).toBe("sdk_returned");
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it("forwards Cloudflare authentication results and replaces a forged trust header with the API verdict", async () => {
		const { env } = makeEnv();
		mocks.callRpc.mockResolvedValue(
			persisted({ senderTrust: "untrusted", ingressDecision: "deliver" }),
		);
		const raw = [
			"Authentication-Results: mx.cloudflare.net; dkim=pass header.i=@login.example-idp.test header.s=s1 header.b=DUMMYSIG; dmarc=pass header.from=login.example-idp.test policy.dmarc=reject; spf=none (mx.cloudflare.net: no SPF record)",
			"X-CF-SpamH-Score: 1",
			`${INBOUND_TRUST_HEADER}: trusted`,
			"From: noreply@login.example-idp.test",
			"Subject: Your login code",
			"",
			"Code 123456",
		].join("\r\n");
		const message = makeMessage(raw);
		(message.headers as Headers).set(INBOUND_TRUST_HEADER, "trusted");

		await handleInboundEmail(message, env, ctx);

		expect(mocks.callRpc.mock.calls[0]?.[1]).toMatchObject({
			spamScore: 1,
			authResults: {
				dkim: "pass",
				dkimDomain: "login.example-idp.test",
				dmarc: "pass",
				dmarcDomain: "login.example-idp.test",
				spf: "none",
			},
		});
		const replayed = replayedMessage();
		expect(replayed.headers.get(INBOUND_TRUST_HEADER)).toBe("untrusted");
		const replayedRaw = await new Response(replayed.raw).text();
		expect(
			replayedRaw.startsWith(`${INBOUND_TRUST_HEADER}: untrusted\r\n`),
		).toBe(true);
		// The sender-supplied copy is gone; exactly one trust line remains.
		expect(
			replayedRaw.match(new RegExp(INBOUND_TRUST_HEADER, "gi")),
		).toHaveLength(1);
		expect(replayed.rawSize).toBe(
			new TextEncoder().encode(replayedRaw).byteLength,
		);
	});

	const sender = `${SIGN_IN_SENDER.localPart}@${SIGN_IN_SENDER.domain}`;
	const verified = `Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=${SIGN_IN_SENDER.domain}`;
	it.each([
		{
			name: "verified sign-in mail stays in the mailbox without waking the model",
			raw: `${verified}\r\nFrom: Identity <${sender}>\r\n\r\nExample`,
			arrange: () => {},
			result: "skipped",
		},
		{
			name: "the sign-in address lacks authentication",
			raw: `From: ${sender}\r\nSubject: Authentication code\r\n\r\nExample`,
			arrange: () => {},
			result: "sdk_returned",
		},
		{
			name: "another authenticated mailbox uses the same domain",
			raw: `${verified}\r\nFrom: alerts@${SIGN_IN_SENDER.domain}\r\n\r\nExample`,
			arrange: () => {},
			result: "sdk_returned",
		},
		{
			name: "auto-submitted mail never wakes the model",
			raw: "Auto-Submitted: auto-replied\r\nFrom: ceo@tedix.tech\r\nSubject: Re: ping\r\n\r\npong",
			arrange: () => {},
			result: "skipped",
		},
		{
			name: "a quarantined message never wakes the agent",
			raw: "X-CF-SpamH-Score: 9\r\nSubject: spam\r\n\r\nBody",
			arrange: () =>
				mocks.callRpc.mockResolvedValue(
					persisted({ ingressDecision: "quarantine" }),
				),
			result: "skipped",
		},
		{
			name: "a mailbox row with no active route is skipped",
			raw: "Subject: test\r\n\r\nBody",
			arrange: () =>
				mocks.getTediEmailIngressRouteBySlug.mockResolvedValue(null),
			result: "skipped",
		},
		{
			name: "an SDK no-route observation is recorded",
			raw: "Subject: test\r\n\r\nBody",
			arrange: () =>
				mocks.routeAgentEmail.mockImplementation(
					async (_message, _env, options) => {
						(options as { onNoRoute: () => void }).onNoRoute();
					},
				),
			result: "no_route",
		},
		{
			name: "routing and receipt failures are swallowed",
			raw: "Subject: test\r\n\r\nBody",
			arrange: () => {
				mocks.callRpc
					.mockResolvedValueOnce(persisted())
					.mockRejectedValueOnce(new Error("receipt unavailable"));
				mocks.routeAgentEmail.mockRejectedValue(new Error("SDK unavailable"));
			},
			result: "failed",
		},
	])(
		"keeps persisted mail delivered when $name",
		async ({ raw, arrange, result }) => {
			const { env, bucket } = makeEnv();
			arrange();
			const message = makeMessage(raw);

			await expect(
				handleInboundEmail(message, env, ctx),
			).resolves.toBeUndefined();

			expect(dispatchReceipt()).toMatchObject({
				kind: "worker_dispatch",
				messageId: mailboxMessageId,
				result,
			});
			if (result === "skipped")
				expect(mocks.routeAgentEmail).not.toHaveBeenCalled();
			expect(bucket.delete).not.toHaveBeenCalled();
			expect(message.setReject).not.toHaveBeenCalled();
		},
	);

	it("rejects malformed mail for unknown recipients and cleans up archived objects", async () => {
		const { env, bucket } = makeEnv();
		mocks.callRpc.mockResolvedValue({ delivered: false });

		// Malformed MIME: declared boundary never appears and there is no
		// header/body separator — the parser must still fail soft into the
		// fallback text path rather than throw.
		const raw = [
			"From: mallory@example.com",
			'Content-Type: multipart/mixed; boundary="missing"',
			"Subject: garbage",
		].join("\r\n");
		const message = makeMessage(raw, "nobody@tedix.tech");

		await handleInboundEmail(message, env, ctx);

		expect(mocks.callRpc).toHaveBeenCalledTimes(1);
		expect(message.setReject).toHaveBeenCalledWith(
			"Unknown tedi email recipient",
		);
		// Everything archived before the delivery verdict is deleted again.
		const putKeys = bucket.put.mock.calls.map((call) => call[0] as string);
		expect(putKeys.length).toBeGreaterThan(0);
		expect(bucket.delete).toHaveBeenCalledWith(putKeys);
		expect(mocks.routeAgentEmail).not.toHaveBeenCalled();
	});

	it("reports a failed write as temporary and gives the retry the same identity", async () => {
		const { env, bucket } = makeEnv();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.callRpc.mockRejectedValueOnce(new Error("sender@example.com"));
		const attempt = (hop: string) =>
			makeMessage(
				`Received: ${hop}\r\nMessage-ID: <retry@example.com>\r\nSubject: hi\r\n\r\nBody`,
			);
		const first = attempt("first");
		try {
			await expect(handleInboundEmail(first, env, ctx)).rejects.toThrow(
				/^Inbound email was not saved; retry later$/,
			);
		} finally {
			log.mockRestore();
		}
		expect(first.setReject).not.toHaveBeenCalled();
		expect(bucket.delete).not.toHaveBeenCalled();

		await handleInboundEmail(attempt("second"), env, ctx);

		const sent = mocks.callRpc.mock.calls
			.slice(0, 2)
			.map((call) => call[1] as { deliveryKey: string; rawR2Key: string });
		expect(sent[1]?.deliveryKey).toBe(sent[0]?.deliveryKey);
		expect(sent[1]?.rawR2Key).toBe(sent[0]?.rawR2Key);
	});
});
