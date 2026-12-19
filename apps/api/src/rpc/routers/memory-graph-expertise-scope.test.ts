/**
 * `memoryGraph.expertise` tenant scoping.
 *
 * The router resolves an explicit tedi inside the caller's organization, so a
 * tedi from another organization gets the same NOT_FOUND as a missing id.
 * The read never creates a domain for an unknown domain name.
 */

import { createRouterClient } from "@orpc/server";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";

const CALLER_ORG = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const OTHER_ORG = "7c1d5f30-2b44-4e51-9a12-8d3f6b7c9e01";
const FOREIGN_TEDI = "3d1a6a2e-8a4f-4b6e-9c1d-0f2e3a4b5c6d";
const OWN_TEDI = "5b2c7e18-9f30-4a6d-8c14-2e7f9a1b3c5d";
const MISSING_TEDI = "9e4f1c27-6a83-4d5b-b2e0-7c19d8f3a6e4";
const TEDIS = [
	{ id: FOREIGN_TEDI, organizationId: OTHER_ORG },
	{ id: OWN_TEDI, organizationId: CALLER_ORG },
];

const mocks = vi.hoisted(() => ({
	getTediByIdForOrganization: vi.fn(
		async (_db: unknown, id: string, organizationId: string) =>
			TEDIS.find((t) => t.id === id && t.organizationId === organizationId),
	),
	getExpertise: vi.fn(),
	getDomainByName: vi.fn(async () => undefined),
	getOrCreateDomain: vi.fn(),
}));

vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediByIdForOrganization: mocks.getTediByIdForOrganization,
}));
vi.mock("@tedix/db/queries/memory-graph/expertise", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/memory-graph/expertise")
	>()),
	getExpertise: mocks.getExpertise,
}));

vi.mock("@tedix/db/queries/memory-graph/domains", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/memory-graph/domains")
	>()),
	getDomainByName: mocks.getDomainByName,
	getOrCreateDomain: mocks.getOrCreateDomain,
}));

const { userContext } = bindTestContexts({
	organizationId: CALLER_ORG,
	url: "https://api.tedix.test/rpc/memory-graph",
	user: { permissions: ["tedis:read"] },
});

async function callExpertise(tediId: string, domain?: string) {
	const { memoryGraphContractRouter } = await import("./memory-graph");
	const client = createRouterClient(memoryGraphContractRouter, {
		context: userContext(),
	});
	return client.expertise({ tediId, domain });
}

describe("memoryGraph.expertise tenant scope", () => {
	// Warm the expensive fixture ONCE, outside any assertion body. `callExpertise` dynamically imports the memory-graph router module.
	// Paying that inside whichever `it()` runs first puts it under vitest's 5s
	// default, so under CPU contention — a shared CI runner, or a busy laptop —
	// the test times out and reports as a failure of the assertion rather than
	// of the fixture.
	beforeAll(async () => {
		await import("./memory-graph");
	}, 120_000);

	it("answers another organization's tedi like a missing one", async () => {
		mocks.getExpertise.mockResolvedValue([]);

		const foreign = await callExpertise(FOREIGN_TEDI).catch((e: unknown) => e);
		const missing = await callExpertise(MISSING_TEDI).catch((e: unknown) => e);
		expect(foreign).toMatchObject({ code: "NOT_FOUND" });
		expect(missing).toMatchObject({ code: "NOT_FOUND" });
		expect((foreign as Error).message).toBe((missing as Error).message);
		expect(mocks.getExpertise).not.toHaveBeenCalled();
	});

	it("reads a tedi in the caller's own organization", async () => {
		mocks.getExpertise.mockResolvedValue([]);

		await expect(callExpertise(OWN_TEDI)).resolves.toEqual({ expertise: [] });
		expect(mocks.getExpertise).toHaveBeenCalled();
	});

	it("answers an unknown domain with no expertise and creates no domain", async () => {
		mocks.getExpertise.mockClear();

		await expect(callExpertise(OWN_TEDI, "unknown-domain")).resolves.toEqual({
			expertise: [],
		});
		expect(mocks.getOrCreateDomain).not.toHaveBeenCalled();
		expect(mocks.getExpertise).not.toHaveBeenCalled();
	});
});
