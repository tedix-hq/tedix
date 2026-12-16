import { describe, expect, it, vi, afterEach } from "vite-plus/test";
import {
	outboundGmailCredential,
	checkSentMailReadAccess,
	outboundMime,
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
