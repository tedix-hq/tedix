import { createRouterClient } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { ConversationArtifactPinConflictError } from "@tedix/db/queries/conversation-artifact-pins";
import { ConversationCapabilityConflictError } from "@tedix/db/queries/conversation-capabilities";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({
	access: vi.fn(),
	getCapability: vi.fn(),
	attachCapability: vi.fn(),
	pinArtifact: vi.fn(),
}));
vi.mock("../kernel/kernel-event-rows", async (importOriginal) => ({
	...(await importOriginal<typeof import("../kernel/kernel-event-rows")>()),
	ensureHomeConversationAccess: mocks.access,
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

import { kernelRuntimeContractRouter } from "../kernel-runtime";

const ORG_ID = "org-fictional";

function client() {
	const context = {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["*"],
		},
		authType: "apikey",
		db: {},
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: { limit: vi.fn(async () => ({ success: true })) },
		url: new URL("https://api.tedix.test/rpc/kernel-runtime"),
		waitUntil: () => {},
	} as unknown as BaseContext;
	return createRouterClient(kernelRuntimeContractRouter, { context });
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.access.mockResolvedValue(undefined);
});

it("reports a replay name already used on the conversation as CONFLICT when attaching a capability", async () => {
	mocks.getCapability.mockResolvedValue({
		id: "5d1c6a56-1c0a-4d5f-8f4a-3a9d4b6a2f10",
		status: "active",
		name: "Capability",
		slug: "capability",
	});
	mocks.attachCapability.mockRejectedValue(
		new ConversationCapabilityConflictError(),
	);
	await expect(
		client().attachConversationCapability({
			conversationId: "home:fictional",
			capabilityId: "5d1c6a56-1c0a-4d5f-8f4a-3a9d4b6a2f10",
			replayName: "notes",
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
});

it("reports a replay name already used on the conversation as CONFLICT when pinning an artifact", async () => {
	mocks.pinArtifact.mockRejectedValue(
		new ConversationArtifactPinConflictError(),
	);
	await expect(
		client().attachConversationArtifactPin({
			conversationId: "home:fictional",
			artifactId: "artifact-1",
			replayName: "notes",
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
});
