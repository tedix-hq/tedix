import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	upsertTool: vi.fn(async () => ({})),
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppById: vi.fn(async (_db: unknown, id: string) => ({
		id,
		slug: "google",
		metadata: {},
	})),
	updateApp: vi.fn(async () => null),
}));
vi.mock("@tedix/db/queries/tools/app-tools", () => ({
	getToolsByAppId: vi.fn(async () => []),
	upsertTool: mocks.upsertTool,
	deleteTool: vi.fn(async () => undefined),
}));

import { useFakeAbortTimeouts } from "../../test/fake-abort-timeout";
import { GOOGLE_DISCOVERY_FETCH_TIMEOUT_MS } from "./google-discovery-document";
import {
	googleDiscoveryToolImportTestInternals as internals,
	runGoogleDiscoveryToolImport,
} from "./google-discovery-tool-import";

describe("google discovery tool import", () => {
	it("requires an explicit split Google connection provider", () => {
		expect(() =>
			internals.requireGoogleConnectionProviderId(undefined),
		).toThrow(/product-scoped Google connectionProviderId/i);
		expect(internals.requireGoogleConnectionProviderId("google-gmail")).toBe(
			"google-gmail",
		);
	});

	it("declares writeCapability from the HTTP method on every imported tool", async () => {
		const doc = {
			rootUrl: "https://acme.googleapis.com/",
			methods: Object.fromEntries(
				(
					[
						["acme.things.list", "GET"],
						["acme.things.create", "POST"],
						["acme.things.replace", "PUT"],
						["acme.things.patch", "PATCH"],
						["acme.things.delete", "DELETE"],
					] as const
				).map(([id, httpMethod]) => [
					id.split(".").at(-1)!,
					{
						id,
						httpMethod,
						path: `v1/things${httpMethod === "GET" ? "" : "/mutate"}`,
					},
				]),
			),
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify(doc))),
		);

		await runGoogleDiscoveryToolImport({} as never, {
			appId: "app-google",
			services: [{ name: "acme", version: "v1" }],
			connectionProviderId: "google-acme",
			dryRun: false,
		});

		const byMethod = new Map(
			mocks.upsertTool.mock.calls.map((call) => [
				(call[1] as { config: { method: string } }).config.method,
				(call[1] as { writeCapability: string }).writeCapability,
			]),
		);
		expect(byMethod).toEqual(
			new Map([
				["GET", "read"],
				["POST", "write"],
				["PUT", "write"],
				["PATCH", "write"],
				["DELETE", "destructive"],
			]),
		);
	});

	it("keeps Gmail's fixed user ID out of the input schema and resolves body references", async () => {
		const doc = {
			rootUrl: "https://gmail.googleapis.com/",
			schemas: { Message: { properties: { raw: { type: "string" } } } },
			resources: {
				messages: {
					methods: {
						send: {
							id: "gmail.users.messages.send",
							httpMethod: "POST",
							path: "gmail/v1/users/{userId}/messages/send",
							parameters: { userId: { type: "string", required: true } },
							request: { $ref: "Message" },
							response: { $ref: "Message" },
						},
					},
				},
			},
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify(doc))),
		);

		await runGoogleDiscoveryToolImport({} as never, {
			appId: "app-google",
			services: [{ name: "gmail", version: "v1" }],
			connectionProviderId: "google-gmail",
			dryRun: false,
		});

		const messageSchema = {
			type: "object",
			properties: { raw: { type: "string" } },
		};
		expect(mocks.upsertTool).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				inputSchema: {
					type: "object",
					properties: { body: messageSchema },
					required: ["body"],
					additionalProperties: false,
				},
				outputSchema: messageSchema,
				config: expect.objectContaining({ staticParams: { userId: "me" } }),
			}),
		);
	});

	it("fails with a timeout error when the discovery URL never responds", async () => {
		useFakeAbortTimeouts();
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init?: RequestInit) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () =>
							reject(init.signal?.reason),
						);
					}),
			),
		);
		const result = runGoogleDiscoveryToolImport({} as never, {
			appId: "app-google",
			services: [{ name: "acme", version: "v1" }],
			connectionProviderId: "google-acme",
			dryRun: true,
		});
		const assertion = expect(result).rejects.toThrow(
			/timed out for acme v1 after 15000ms/,
		);
		await vi.advanceTimersByTimeAsync(GOOGLE_DISCOVERY_FETCH_TIMEOUT_MS);
		await assertion;
	});

	it("rejects an oversized body without parsing it", async () => {
		const parse = vi.spyOn(JSON, "parse");
		const chunk = new Uint8Array(1024 * 1024).fill(0x20);
		let sent = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				sent += 1;
				controller.enqueue(chunk);
				if (sent > 20) controller.close();
			},
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body)),
		);
		await expect(
			runGoogleDiscoveryToolImport({} as never, {
				appId: "app-google",
				services: [{ name: "acme", version: "v1" }],
				connectionProviderId: "google-acme",
				dryRun: true,
			}),
		).rejects.toThrow(/exceeded 5242880 bytes/);
		expect(parse).not.toHaveBeenCalled();
		expect(sent).toBeLessThan(10);
		parse.mockRestore();
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	mocks.upsertTool.mockClear();
});
