import type { Tedi } from "@tedix/db/schema/tedis";
import "@tedix/db/test/register-mocked-d1-client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	createDbClient: vi.fn(),
	decryptTediSecret: vi.fn(),
	getAllTediSecrets: vi.fn(),
	getOrganizationById: vi.fn(),
	getRuntimeProfileById: vi.fn(),
	lookupTediByHostname: vi.fn(),
}));

vi.mock("@tedix/db/client", () => ({
	createDbClient: mocks.createDbClient,
}));

vi.mock("@tedix/db/queries/control-plane/definitions", () => ({
	getRuntimeProfileById: mocks.getRuntimeProfileById,
}));

vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.getOrganizationById,
}));

vi.mock("@tedix/db/queries/tedi-secrets", () => ({
	getAllTediSecrets: mocks.getAllTediSecrets,
}));

vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptTediSecret: mocks.decryptTediSecret,
}));

vi.mock("@tedix/db/utils/tedi-routing", () => ({
	lookupTediByHostname: mocks.lookupTediByHostname,
}));

import { invalidateResolveCache, resolveTedi } from "./resolve";

const tedi = {
	id: "tedi-1",
	slug: "cto",
	displayName: "CTO",
	runtimeProfileId: "profile-original",
	organizationId: "org-1",
	status: "active",
	updatedAt: "2026-06-12T00:00:00.000Z",
} satisfies Partial<Tedi>;

function resolve(masterKey?: string) {
	return resolveTedi({}, "cto.tedi.tedix.dev", "production", masterKey);
}

describe("resolveTedi", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		invalidateResolveCache();
		mocks.createDbClient.mockReturnValue({});
		mocks.lookupTediByHostname.mockResolvedValue(tedi);
		mocks.getAllTediSecrets.mockResolvedValue([]);
		mocks.getRuntimeProfileById.mockResolvedValue({ config: {} });
		mocks.getOrganizationById.mockResolvedValue(null);
	});

	afterEach(() => vi.restoreAllMocks());

	it("refuses a cached agent after its profile binding disappears", async () => {
		expect(await resolve()).not.toBeNull();
		mocks.lookupTediByHostname.mockResolvedValue({
			...tedi,
			runtimeProfileId: null,
		});
		expect(await resolve()).toBeNull();
	});

	it("refuses to serve a cached config once the tedi is paused", async () => {
		expect(await resolve()).not.toBeNull();

		mocks.lookupTediByHostname.mockResolvedValue({ ...tedi, status: "paused" });
		expect(await resolve()).toBeNull();
	});

	it("lets an operator's schedule call reach a paused tedi, and nothing else", async () => {
		mocks.lookupTediByHostname.mockResolvedValue({ ...tedi, status: "paused" });
		const reach = (reachPaused: boolean) =>
			resolveTedi(
				{},
				"cto.tedi.tedix.dev",
				"production",
				undefined,
				undefined,
				undefined,
				undefined,
				reachPaused,
			);

		expect(await reach(true)).toMatchObject({ id: "tedi-1" });
		expect(await reach(false)).toBeNull();
		mocks.lookupTediByHostname.mockResolvedValue({ ...tedi, status: "error" });
		expect(await reach(true)).toBeNull();
	});

	it("resolves tedi identity and refreshes egress policy when its profile changes", async () => {
		const configuredTedi = { ...tedi, runtimeProfileId: "profile-original" };
		mocks.lookupTediByHostname.mockResolvedValue(configuredTedi);
		mocks.getOrganizationById.mockResolvedValue({
			descopeTenantId: "tenant-1",
		});
		mocks.getRuntimeProfileById.mockResolvedValue({
			config: {
				runtimePolicy: {
					workstationEgress: { allowedHosts: ["api.github.com"] },
				},
			},
		});

		expect(await resolve()).toMatchObject({
			id: "tedi-1",
			slug: "cto",
			organizationId: "org-1",
			organizationDescopeTenantId: "tenant-1",
			runtimeKind: "agent",
			workstationEgress: { allowedHosts: ["api.github.com"] },
		});

		mocks.lookupTediByHostname.mockResolvedValue({
			...configuredTedi,
			runtimeProfileId: "profile-restricted",
		});
		mocks.getRuntimeProfileById.mockResolvedValue({ config: {} });

		expect(await resolve()).toMatchObject({ workstationEgress: null });
	});

	it("rejects an undecryptable secret without exposing private details", async () => {
		mocks.getAllTediSecrets.mockResolvedValue([
			{ name: "GITHUB_PAT", encryptedValue: "a" },
			{ name: "DESCOPE_ACCESS_KEY", encryptedValue: "b" },
		]);
		mocks.decryptTediSecret.mockResolvedValueOnce("ok").mockRejectedValueOnce(
			new Error("signed-token", {
				cause: new Error("private decrypt context"),
			}),
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const failure = resolve("master-key");
		await expect(failure).rejects.toThrow(/Unable to decrypt 1\/2 secrets/);
		await expect(failure).rejects.not.toThrow(
			/DESCOPE_ACCESS_KEY|signed-token/,
		);
		expect(errorSpy).toHaveBeenCalledWith(
			expect.objectContaining({ event: "resolve.secret_decryption_failed" }),
		);
		expect(JSON.stringify(errorSpy.mock.calls)).not.toMatch(
			/DESCOPE_ACCESS_KEY|signed-token|private decrypt context/,
		);
	});

	it("keeps optional lookup fallbacks without logging private causes", async () => {
		mocks.lookupTediByHostname.mockResolvedValue({
			...tedi,
			runtimeProfileId: "profile-original",
		});
		const error = new Error("private access token", {
			cause: new Error("private query detail"),
		});
		mocks.getRuntimeProfileById.mockRejectedValue(error);
		mocks.getOrganizationById.mockRejectedValue(error);
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		expect(await resolve()).toMatchObject({
			runtimeProfileConfig: null,
			organizationDescopeTenantId: null,
		});
		expect(warnSpy).toHaveBeenCalledWith(
			expect.objectContaining({ event: "resolve.runtime_profile_load_failed" }),
		);
		expect(warnSpy).toHaveBeenCalledWith(
			expect.objectContaining({ event: "resolve.organization_load_failed" }),
		);
		expect(JSON.stringify(warnSpy.mock.calls)).not.toMatch(
			/private access token|private query detail/,
		);
	});
});
