import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ConversationArtifactPinConflictError } from "@tedix/db/queries/conversation-artifact-pins";
import { ConversationCapabilityConflictError } from "@tedix/db/queries/conversation-capabilities";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	getOrganization: vi.fn(),
	requireTediAccess: vi.fn(),
	getCapability: vi.fn(),
	attachCapability: vi.fn(),
	pinArtifact: vi.fn(),
}));
vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.getOrganization,
	getOrganizationByDescopeId: mocks.getOrganization,
}));
vi.mock("./helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("./helpers")>()),
	requireTediAccess: mocks.requireTediAccess,
}));
vi.mock("@tedix/db/queries/capabilities", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/capabilities")>()),
	getCapabilityByIdForOrganization: mocks.getCapability,
}));
vi.mock(
	"@tedix/db/queries/conversation-capabilities",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/conversation-capabilities")
		>()),
		attachConversationCapability: mocks.attachCapability,
	}),
);
vi.mock("../../../lib/conversation-artifact-pins", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../lib/conversation-artifact-pins")
	>()),
	pinConversationArtifactRevision: mocks.pinArtifact,
}));

import {
	assertEmbeddedRuntimeIdentity,
	attachEmbeddedConversationArtifactPinProcedure,
	attachEmbeddedConversationCapabilityProcedure,
} from "./embedded-conversation-capabilities";

describe("embedded conversation capability authority", () => {
	it("accepts only the matching service-bound tedi runtime", () => {
		expect(() =>
			assertEmbeddedRuntimeIdentity(
				{ authType: "service-binding", tediId: "tedi-a" },
				"tedi-a",
			),
		).not.toThrow();
		for (const context of [
			{ authType: "user", tediId: "tedi-a" },
			{ authType: "service-binding", tediId: "tedi-b" },
			{ authType: "service-binding" },
		]) {
			expect(() => assertEmbeddedRuntimeIdentity(context, "tedi-a")).toThrow(
				"matching tedi runtime",
			);
		}
	});
});

describe("embedded replay name collisions", () => {
	const ORG_ID = "org-fictional";
	const TEDI_ID = "55555555-5555-4555-8555-555555555555";
	const target = {
		tediId: TEDI_ID,
		conversationId: `embed:${"a".repeat(32)}`,
		hostUserId: "host-user-1",
		replayName: "notes",
	};
	const context = {
		db: {},
		env: { ENVIRONMENT: "production" },
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Tedi-Id": TEDI_ID,
			"X-Tedix-Org-Id": ORG_ID,
			"X-Tedix-Tedi-Scopes": "apps:write",
		}),
	} as unknown as BaseContext;

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getOrganization.mockResolvedValue({ id: ORG_ID });
		mocks.requireTediAccess.mockResolvedValue({
			id: TEDI_ID,
			organizationId: ORG_ID,
		});
	});

	it("reports a used replay name as CONFLICT when attaching a capability", async () => {
		const capabilityId = "5d1c6a56-1c0a-4d5f-8f4a-3a9d4b6a2f10";
		mocks.getCapability.mockResolvedValue({
			id: capabilityId,
			status: "active",
			name: "Capability",
			slug: "capability",
		});
		mocks.attachCapability.mockRejectedValue(
			new ConversationCapabilityConflictError(),
		);
		await expect(
			createRouterClient(attachEmbeddedConversationCapabilityProcedure, {
				context,
			})({ ...target, capabilityId }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("reports a used replay name as CONFLICT when pinning an artifact", async () => {
		mocks.pinArtifact.mockRejectedValue(
			new ConversationArtifactPinConflictError(),
		);
		await expect(
			createRouterClient(attachEmbeddedConversationArtifactPinProcedure, {
				context,
			})({ ...target, artifactId: "artifact-1" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});
