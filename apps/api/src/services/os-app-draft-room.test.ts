import { describe, expect, it } from "vite-plus/test";
import type { OsAppDraftContent } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { requestAppDraftRoom } from "./os-app-draft-room";

function roomsReturning(response: () => Response) {
	return {
		getByName: () => ({ fetch: async () => response() }),
	} as unknown as DurableObjectNamespace;
}

function request(response: () => Response) {
	return requestAppDraftRoom({
		rooms: roomsReturning(response),
		env: {},
		organizationId: "org-example",
		tenantSlug: "example",
		workspaceId: "ws-1",
		gadgetId: "gadget-1",
		proposalId: "proposal-1",
		baseRevisionId: "revision-1",
		sequence: 1,
		content: { manifest: {}, files: {} } as unknown as OsAppDraftContent,
		actor: { kind: "user", id: "user-1" },
	});
}

describe("requestAppDraftRoom failures", () => {
	it.each([
		["a room server error", () => new Response("boom", { status: 503 })],
		["a null body", () => Response.json(null)],
		["a non-JSON body", () => new Response("not json")],
	])("treats %s as unavailable", async (_label, response) => {
		await expect(request(response)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	it.each([
		[409, "CONFLICT"],
		[400, "BAD_REQUEST"],
	])("maps room status %i to %s", async (status, code) => {
		await expect(
			request(() => new Response("refused", { status })),
		).rejects.toMatchObject({ code });
	});
});
