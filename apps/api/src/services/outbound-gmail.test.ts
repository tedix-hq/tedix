import { describe, expect, it, vi, afterEach } from "vite-plus/test";
import {
	outboundGmailCredential,
	checkSentMailReadAccess,
	outboundMime,
	sendOutboundGmail,
	OutboundGmailNotSentError,
} from "./outbound-gmail";

afterEach(() => vi.unstubAllGlobals());

it("does not treat an empty sent mailbox as proof of body-read consent", async () => {
	const request = vi.fn().mockResolvedValue(Response.json({ messages: [] }));
	vi.stubGlobal("fetch", request);
	expect(await checkSentMailReadAccess("fictional-token")).toBe("unknown");
	expect(request).toHaveBeenCalledTimes(1);
});

it.each([
	[200, "verified"],
	[403, "denied"],
])("checks full-message read permission (%i)", async (status, access) => {
	const request = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({ messages: [{ id: "sent/example" }] }),
		)
		.mockResolvedValueOnce(new Response(null, { status }));
	vi.stubGlobal("fetch", request);
	expect(await checkSentMailReadAccess("fictional-token")).toBe(access);
});

const draft = {
	channel: "email",
	topic: "partners",
	recipient: "lina@example.test",
	subject: "Grüße",
	body: "Hallo Lina, vielen Dank!",
	reasoning: "Fictional follow-up",
	sources: [],
	risks: [],
};
describe("outbound Gmail adapter", () => {
	it("does not deliver an approved alias draft after Gmail revokes its sender", async () => {
		const from = "team@example.test";
		const raw = outboundMime({ ...draft, from });
		expect(Buffer.from(raw, "base64url").toString()).toContain(
			"From: team@example.test\r\n",
		);
		const request = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					sendAs: [{ sendAsEmail: from, verificationStatus: "accepted" }],
				}),
			)
			.mockResolvedValueOnce(Response.json({ id: "draft_1" }))
			.mockResolvedValueOnce(
				Response.json({
					sendAs: [{ sendAsEmail: from, verificationStatus: "pending" }],
				}),
			);
		vi.stubGlobal("fetch", request);
		await expect(
			sendOutboundGmail("fictional-token", raw, from),
		).rejects.toThrow(/not verified/);
		expect(request).toHaveBeenCalledTimes(3);
	});
	it("bounds draft and send calls and reports a stalled send for reconciliation", async () => {
		const signals: AbortSignal[] = [];
		const request = vi.fn((_url: string, init: RequestInit) => {
			if (init.signal) signals.push(init.signal);
			if (signals.length === 1)
				return Promise.resolve(Response.json({ id: "draft/example" }));
			return Promise.reject(
				new DOMException("The operation timed out.", "TimeoutError"),
			);
		});
		vi.stubGlobal("fetch", request);
		await expect(sendOutboundGmail("fictional-token", "raw")).rejects.toThrow(
			"Gmail send result requires reconciliation",
		);
		expect(request).toHaveBeenCalledTimes(2);
		expect(signals).toHaveLength(2);
	});
	it("reports an expired login at draft creation as not sent", async () => {
		const request = vi
			.fn()
			.mockResolvedValue(new Response(null, { status: 401 }));
		vi.stubGlobal("fetch", request);
		const failure = sendOutboundGmail("fictional-token", "raw");
		await expect(failure).rejects.toBeInstanceOf(OutboundGmailNotSentError);
		await expect(failure).rejects.toThrow(/Reconnect this Gmail account/);
		expect(request).toHaveBeenCalledTimes(1);
	});
	it("rejects header injection", () => {
		expect(() =>
			outboundMime({
				...draft,
				recipient: "lina@example.test\r\nBcc: hidden@example.test",
			}),
		).toThrow();
		expect(() =>
			outboundMime({ ...draft, subject: "Hi\r\nBcc: hidden@example.test" }),
		).toThrow();
	});
	it("preserves a 40,000-character CJK body in the Gmail message", () => {
		const body = "你好世界".repeat(10_000);
		const raw = outboundMime({ ...draft, body });
		const message = Buffer.from(raw, "base64url").toString("ascii");
		const [headers, encodedBody] = message.split("\r\n\r\n");
		expect(headers).toContain("Subject: =?UTF-8?B?R3LDvMOfZQ==?=");
		expect(Buffer.from(encodedBody ?? "", "base64").toString("utf8")).toBe(
			body,
		);
	});
});

const connections = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../rpc/routers/connections/connection-candidates", () => ({
	fetchNamedConnection: connections.resolve,
}));
vi.mock("@tedix/db/queries/connection-providers", () => ({
	getConnectionProviderByDescopeAppId: async () => ({ id: "google-gmail" }),
}));

it("resolves the signed-in owner's account and requires compose consent for sending", async () => {
	connections.resolve.mockResolvedValue({
		accessToken: "fictional-read-token",
		scopes: [],
	});
	const context = {
		authType: "user",
		user: { sub: "rosa-sub" },
	} as unknown as import("../rpc/orpc").BaseContext;
	expect(
		await outboundGmailCredential(context, "gmail", "rosa-account", "read"),
	).toBe("fictional-read-token");
	await expect(
		outboundGmailCredential(context, "gmail", "rosa-account"),
	).rejects.toThrow("compose consent");
	await expect(
		outboundGmailCredential(
			{ ...context, authType: "tedi" },
			"gmail",
			"rosa-account",
			"read",
		),
	).rejects.toThrow("signed-in account owner");
});
