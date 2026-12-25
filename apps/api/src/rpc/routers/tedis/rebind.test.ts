import { RPCHandler } from "@orpc/server/fetch";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { updateTedi } from "@tedix/db/queries/tedis";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import {
	computeRebindAgentId,
	performRebindIsolate,
	rebindProcedure,
} from "./rebind";

const CANARY = "https://hooks.example.test/secret-token";

vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById: vi.fn(),
}));
vi.mock("@tedix/db/queries/tedis", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedis")>()),
	updateTedi: vi.fn(async (_db: unknown, id: string, patch: object) => ({
		id,
		slug: "echo",
		...patch,
	})),
}));
vi.mock("../../audit-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../audit-helpers")>()),
	emitAuditEvent: vi.fn(async () => {
		throw new TypeError(`audit insert failed for ${CANARY}`);
	}),
}));

afterEach(() => vi.restoreAllMocks());

describe("computeRebindAgentId", () => {
	test("appends a random suffix when the generated name collides with the current value", () => {
		// Same millisecond already produced the current id — must still differ.
		const { isolateAgentId, previous } = computeRebindAgentId({
			slug: "echo",
			id: "33333333-3333-3333-3333-333333333333",
			currentIsolateAgentId:
				"33333333-3333-3333-3333-333333333333-rebind-1790000000000",
			now: 1_790_000_000_000,
			randomSuffix: () => "abcd1234",
		});

		expect(previous).toBe(
			"33333333-3333-3333-3333-333333333333-rebind-1790000000000",
		);
		expect(isolateAgentId).toBe(
			"33333333-3333-3333-3333-333333333333-rebind-1790000000000-abcd1234",
		);
		expect(isolateAgentId).not.toBe(previous);
	});
});

test("rebind returns 404 when the tedi disappears after the access check", async () => {
	const tediId = "44444444-4444-4444-8444-444444444444";
	const organizationId = "55555555-5555-4555-8555-555555555555";
	vi.mocked(getTediById).mockResolvedValueOnce({
		id: tediId,
		organizationId,
		slug: "echo",
		isolateAgentId: "echo",
	} as Awaited<ReturnType<typeof getTediById>>);
	vi.mocked(updateTedi).mockResolvedValueOnce(undefined);

	const handler = new RPCHandler({ tedis: { rebind: rebindProcedure } });
	const { response } = await handler.handle(
		new Request("https://api.tedix.test/rpc/tedis/rebind", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ json: { tediId } }),
		}),
		{
			prefix: "/rpc",
			context: {
				db: {},
				env: {},
				headers: new Headers(),
				organizationId,
				authType: "apikey",
				apiKey: { scopes: ["platform:admin"] },
			} as never,
		},
	);

	expect(response?.status).toBe(404);
	expect(await response?.json()).toMatchObject({
		json: { code: "NOT_FOUND", message: "Tedi not found" },
	});
});

describe("performRebindIsolate", () => {
	test("logs an audit failure as exception structure without its text", async () => {
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		const tedi = {
			id: "44444444-4444-4444-8444-444444444444",
			organizationId: "55555555-5555-4555-8555-555555555555",
			slug: "echo",
			isolateAgentId: "echo",
		};

		await performRebindIsolate(
			{ db: {}, env: {}, authType: "service-binding" } as never,
			tedi as never,
		);

		const logged = JSON.stringify(consoleError.mock.calls, (_key, value) =>
			value instanceof Error
				? { message: value.message, stack: value.stack }
				: value,
		);
		expect(logged).not.toContain("secret-token");
		expect(consoleError).toHaveBeenCalledWith(
			"[Tedis] Failed to emit audit event for tedi.rebind",
			{
				organizationId: tedi.organizationId,
				tediId: tedi.id,
				exception: { type: "TypeError" },
			},
		);
	});
});
