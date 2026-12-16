import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	getCapabilityByIdForOrganization: vi.fn(),
	getCapabilityBySlug: vi.fn(),
	createCapability: vi.fn(),
	updateCapability: vi.fn(),
}));

vi.mock("@tedix/db/queries/capabilities", async (importOriginal) => ({
	...(await importOriginal<object>()),
	getCapabilityByIdForOrganization: mocks.getCapabilityByIdForOrganization,
	getCapabilityBySlug: mocks.getCapabilityBySlug,
	createCapability: mocks.createCapability,
	updateCapability: mocks.updateCapability,
}));

import { bindTestContexts } from "../test-context";
import { capabilitiesContractRouter } from "./capabilities";

const ORGANIZATION_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const CAPABILITY_ID = "6f1f3b0e-2d1c-4b6e-9d57-0f7c1f2f3a11";
const OTHER_ID = "9a7c2d4e-5b3f-4c1a-8e6d-1b2c3d4e5f60";

const { userContext } = bindTestContexts({
	organizationId: ORGANIZATION_ID,
	url: "https://api.tedix.test/rpc/capabilities",
});

const client = () =>
	createRouterClient(capabilitiesContractRouter, {
		context: userContext({ permissions: ["apps:read", "settings:manage"] }),
	});

const existing = {
	id: CAPABILITY_ID,
	organizationId: ORGANIZATION_ID,
	slug: "governance",
};

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("capability slug conflicts and missing rows", () => {
	it("returns CONFLICT when create uses a taken slug", async () => {
		mocks.getCapabilityBySlug.mockResolvedValue({ ...existing, id: OTHER_ID });

		await expect(
			client().create({
				name: "Governance",
				slug: "governance",
				paceLayer: "record",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.createCapability).not.toHaveBeenCalled();
	});

	it("returns CONFLICT when update takes another capability's slug", async () => {
		mocks.getCapabilityByIdForOrganization.mockResolvedValue(existing);
		mocks.getCapabilityBySlug.mockResolvedValue({
			...existing,
			id: OTHER_ID,
			slug: "risk",
		});

		await expect(
			client().update({ id: CAPABILITY_ID, slug: "risk" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.updateCapability).not.toHaveBeenCalled();
	});

	it("returns NOT_FOUND when update finds the capability already deleted", async () => {
		mocks.getCapabilityByIdForOrganization.mockResolvedValue(existing);
		mocks.updateCapability.mockResolvedValue(undefined);

		await expect(
			client().update({ id: CAPABILITY_ID, name: "Renamed" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
