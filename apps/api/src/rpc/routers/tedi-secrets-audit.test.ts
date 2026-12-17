import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const ORG = "org-tedi-owner";
const TARGET = "00000000-0000-4000-8000-000000000001";
const SOURCE = "00000000-0000-4000-8000-000000000002";
const SECRET = "00000000-0000-4000-8000-000000000003";
const VALUE = "sk-live-do-not-log-1234";
const row = (tediId: string) => ({
	id: SECRET,
	tediId,
	name: "OPENAI_API_KEY",
	encryptedValue: "cipher",
	hint: "...1234",
	keyVersion: 3,
	createdBy: "admin",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
});
const mocks = vi.hoisted(() => ({ audit: vi.fn() }));
vi.mock("../tedi-access", async (original) => ({
	...(await original<typeof import("../tedi-access")>()),
	requireTediAccess: async (_context: unknown, id: string) => ({
		id,
		organizationId: ORG,
		slug: null,
	}),
}));
vi.mock("@tedix/db/queries/tedi-secrets", () => ({
	getTediSecret: async (_db: unknown, tediId: string) => row(tediId),
	getTediSecretById: async () => row(TARGET),
	listTediSecrets: async () => [],
	upsertTediSecret: async (_db: unknown, tediId: string) => row(tediId),
	deleteTediSecret: async () => true,
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	encryptTediSecret: async () => "cipher",
	decryptTediSecret: async () => VALUE,
	generateSecretHint: () => "...1234",
}));
vi.mock("../audit-helpers", async (original) => ({
	...(await original<typeof import("../audit-helpers")>()),
	emitAuditEvent: mocks.audit,
}));
import { tediSecretsContractRouter } from "./tedi-secrets";

const client = createRouterClient(tediSecretsContractRouter, {
	context: () =>
		({
			authType: "user",
			db: {},
			env: { SECRETS_MASTER_KEY: "k" },
			headers: new Headers(),
			organizationId: "platform-admin-home-org",
			url: new URL("https://api.tedix.test/rpc"),
			user: {
				sub: "admin",
				roles: ["owner"],
				permissions: ["secrets:manage"],
			},
		}) as unknown as BaseContext,
});

describe("tedi secret audit events", () => {
	beforeEach(() => mocks.audit.mockReset());

	it.each([
		[
			"tedi.secret.set",
			() =>
				client.set({
					tediId: TARGET,
					name: "OPENAI_API_KEY",
					value: VALUE,
				}),
			{},
		],
		[
			"tedi.secret.copied",
			() =>
				client.copy({
					tediId: TARGET,
					sourceTediId: SOURCE,
					name: "OPENAI_API_KEY",
				}),
			{ sourceTediId: SOURCE },
		],
		[
			"tedi.secret.deleted",
			() => client.delete({ tediId: TARGET, secretId: SECRET }),
			{},
		],
	])(
		"%s writes one row in the tedi's organization without the value",
		async (action, run, extra) => {
			await run();
			expect(mocks.audit).toHaveBeenCalledTimes(1);
			const event = mocks.audit.mock.calls[0]?.[1];
			expect(event).toMatchObject({
				organizationId: ORG,
				action,
				resourceType: "tedi",
				resourceId: TARGET,
				metadata: { name: "OPENAI_API_KEY", keyVersion: 3, ...extra },
			});
			const serialized = JSON.stringify(event);
			expect(serialized).not.toContain(VALUE);
			expect(serialized).not.toContain("...1234");
		},
	);
});
