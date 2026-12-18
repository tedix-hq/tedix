import { RPCHandler } from "@orpc/server/fetch";
import {
	authorizeCodingSession,
	revokeCodingSession,
} from "@tedix/provisioning";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { emitAuditEvent } from "../../audit-helpers";
import {
	authorizeCodingSessionProcedure,
	revokeCodingSessionProcedure,
} from "./runtime";

const TEDI_ID = "11111111-1111-4111-8111-111111111111";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const PROV_CONFIG = { workerUrl: "https://cto.tedi.tedix.dev" };

vi.mock("@tedix/provisioning", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/provisioning")>()),
	authorizeCodingSession: vi.fn(),
	revokeCodingSession: vi.fn(),
}));
vi.mock("./helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("./helpers")>()),
	requireTediAccess: vi.fn(async () => ({
		id: TEDI_ID,
		organizationId: ORG_ID,
		slug: "cto",
	})),
	getProvisioningConfig: vi.fn(() => PROV_CONFIG),
}));
vi.mock("../../audit-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../audit-helpers")>()),
	emitAuditEvent: vi.fn(async () => {}),
}));

afterEach(() => vi.clearAllMocks());

async function call(path: "authorize" | "revoke", json: object) {
	const handler = new RPCHandler({
		tedis: {
			authorize: authorizeCodingSessionProcedure,
			revoke: revokeCodingSessionProcedure,
		},
	});
	const { response } = await handler.handle(
		new Request(`https://api.tedix.test/rpc/tedis/${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ json }),
		}),
		{
			prefix: "/rpc",
			context: {
				db: {},
				env: {},
				headers: new Headers(),
				organizationId: ORG_ID,
				authType: "apikey",
				apiKey: { id: "key-1", name: "ops", scopes: ["apps:write"] },
			} as never,
		},
	);
	return (await response?.json()) as { json: { ok: boolean } };
}

describe("coding session audit", () => {
	test("authorize writes one audit row with the calling key and result", async () => {
		vi.mocked(authorizeCodingSession).mockResolvedValueOnce({ ok: true });

		const body = await call("authorize", {
			tediId: TEDI_ID,
			sessionKey: "sess_1",
		});

		expect(body.json.ok).toBe(true);
		expect(authorizeCodingSession).toHaveBeenCalledWith(PROV_CONFIG, {
			sessionKey: "sess_1",
			authorizedBy: "key-1",
		});
		expect(emitAuditEvent).toHaveBeenCalledOnce();
		expect(emitAuditEvent).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				organizationId: ORG_ID,
				actorId: "key-1",
				actorType: "api_key",
				action: "tedi.coding_session.authorize",
				resourceType: "tedi",
				resourceId: TEDI_ID,
				metadata: expect.objectContaining({ ok: true }),
			}),
		);
	});

	test("a failed revoke is still audited with ok false", async () => {
		vi.mocked(revokeCodingSession).mockResolvedValueOnce({
			ok: false,
			error: "tedi runtime timed out",
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		const body = await call("revoke", {
			tediId: TEDI_ID,
			sessionKey: "sess_1",
		});

		expect(body.json.ok).toBe(false);
		expect(emitAuditEvent).toHaveBeenCalledOnce();
		expect(emitAuditEvent).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				organizationId: ORG_ID,
				actorId: "key-1",
				actorType: "api_key",
				action: "tedi.coding_session.revoke",
				resourceId: TEDI_ID,
				metadata: expect.objectContaining({ ok: false }),
			}),
		);
	});
});
