import { createRouterClient } from "@orpc/server";
import * as runs from "@tedix/db/queries/skill-runs/reports";
import * as activity from "@tedix/db/queries/agent-session-turn-reads";
import * as requestLedger from "@tedix/db/queries/agent-session-requests";
import * as delegation from "../../services/personal-resource-delegation-run";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { workAgentSessionsContractRouter } from "./work-agent-sessions";
import type { BaseContext } from "../orpc";

const id = "10000000-0000-4000-8000-000000000001";
const source = {
	workspaceResourceId: id,
	workspaceId: id,
	providerId: "tedix-session-activity",
	resourceType: "session_activity",
	providerResourceId: "canonical-ada",
	connectionScope: "user",
	personalOwnerUserId: "ada-sub",
	connectionInstanceId: id,
	delegationId: id,
	requiredScopes: [],
	operations: ["read"],
	toolIds: ["list_agent_session_activity"],
};
function client(toolId = "list_agent_session_activity") {
	return createRouterClient(workAgentSessionsContractRouter, {
		context: {
			authType: "service-binding",
			organizationId: id,
			tediId: id,
			tediScopes: ["mcp:work.read"],
			db: {},
			env: { ENVIRONMENT: "test" },
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Tedi-Id": id,
				"X-Tedix-Tedi-Scopes": "mcp:work.read",
				"X-Tedix-Mcp-Tool-Id": toolId,
				"X-Tedix-Skill-Run-Id": id,
				"X-Tedix-Workflow-Execution-Epoch": "1",
			}),
		} as BaseContext,
	});
}
beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(activity, "getAgentSessionActivitySnapshot").mockResolvedValue(10);
});
describe("delegated session activity reader", () => {
	it("reports missing consent for the gateway tool and forbids other methods without reading private rows", async () => {
		vi.spyOn(runs, "getSkillRun").mockResolvedValue({
			id,
			tediId: id,
			skillId: id,
			skillRevision: 1,
			resourceAccessEnvelope: null,
		} as never);
		const read = vi.spyOn(activity, "listAgentSessionActivity");
		const ledger = vi.spyOn(requestLedger, "listAgentSessionRequests");
		await expect(
			client("tedix__list_agent_session_activity").listActivity({
				since: "2026-10-01T00:00:00Z",
				requests: { statuses: ["in_progress"] },
			}),
		).resolves.toMatchObject({ status: "needs_grant", data: [] });
		await expect(
			client("tedix__list_agent_session_requests").listActivity({
				since: "2026-10-01T00:00:00Z",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(read).not.toHaveBeenCalled();
		expect(ledger).not.toHaveBeenCalled();
	});
	it("reads only the grant's canonical ledger owner, scrubs secrets and rechecks consent", async () => {
		vi.spyOn(runs, "getSkillRun").mockResolvedValue({
			id,
			tediId: id,
			skillId: id,
			skillRevision: 1,
			resourceAccessEnvelope: { version: 1, sources: [source] },
		} as never);
		const auth = vi
			.spyOn(delegation, "authorizePersonalResourceDelegation")
			.mockResolvedValue({
				delegation: { accountSubject: "canonical-ada" },
			} as never);
		const read = vi
			.spyOn(activity, "listAgentSessionActivity")
			.mockResolvedValue({
				data: [
					{
						id,
						harness: "codex",
						sessionKey: "chat",
						repository: "sample",
						kind: "turn",
						sourceAt: "2026-10-01T01:00:00Z",
						body: "Authorization: Bearer secret-value",
						activity: "api_key=never-share-this",
					},
				],
				nextCursor: null,
			} as never);
		vi.spyOn(activity, "listAgentSessionActivityCoverage").mockResolvedValue([
			{ date: "2026-10-01", eventCount: 1, activityDigestCount: 1 },
		] as never);
		const result = await client().listActivity({
			since: "2026-10-01T00:00:00Z",
			until: "2026-10-02T00:00:00Z",
		});
		expect(read).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: id,
				userId: "canonical-ada",
				since: "2026-10-01T00:00:00.000Z",
				until: "2026-10-02T00:00:00.000Z",
				snapshotId: 10,
				eventBodies: expect.objectContaining({
					read: expect.any(Function),
				}),
			}),
		);
		expect(auth).toHaveBeenCalledTimes(2);
		expect(result.status).toBe("ready");
		expect(result.data).toHaveLength(1);
		expect(JSON.stringify(result)).not.toContain("secret-value");
		expect(JSON.stringify(result)).not.toContain("never-share-this");
	});
	it("does not deliver bytes when consent is revoked during the query", async () => {
		vi.spyOn(runs, "getSkillRun").mockResolvedValue({
			id,
			tediId: id,
			skillId: id,
			skillRevision: 1,
			resourceAccessEnvelope: { version: 1, sources: [source] },
		} as never);
		const auth = vi
			.spyOn(delegation, "authorizePersonalResourceDelegation")
			.mockResolvedValue({
				delegation: { accountSubject: "canonical-ada" },
			} as never);
		vi.spyOn(activity, "listAgentSessionActivity").mockResolvedValue({
			data: [],
			nextCursor: null,
		} as never);
		vi.spyOn(activity, "listAgentSessionActivityCoverage").mockResolvedValue(
			[],
		);
		vi.spyOn(requestLedger, "listAgentSessionRequests").mockImplementation(
			async () => {
				auth.mockRejectedValue(new Error("revoked"));
				return [];
			},
		);
		await expect(
			client().listActivity({
				since: "2026-10-01T00:00:00Z",
				until: "2026-10-02T00:00:00Z",
				requests: { statuses: ["done"] },
			}),
		).rejects.toThrow("revoked");
	});
	it("reads and scrubs derived requests only for the live delegation's owner", async () => {
		vi.spyOn(runs, "getSkillRun").mockResolvedValue({
			id,
			tediId: id,
			skillId: id,
			skillRevision: 1,
			resourceAccessEnvelope: { version: 1, sources: [source] },
		} as never);
		vi.spyOn(
			delegation,
			"authorizePersonalResourceDelegation",
		).mockResolvedValue({
			delegation: { accountSubject: "canonical-ada" },
		} as never);
		vi.spyOn(activity, "listAgentSessionActivity").mockResolvedValue({
			data: [],
			nextCursor: null,
		} as never);
		vi.spyOn(activity, "listAgentSessionActivityCoverage").mockResolvedValue(
			[],
		);
		const ledger = vi
			.spyOn(requestLedger, "listAgentSessionRequests")
			.mockResolvedValue([
				{
					id,
					harness: "codex",
					sessionKey: "chat",
					repository: "sample",
					kind: "request",
					status: "done",
					text: "api_key=never-share-this",
					evidence: "Authorization: Bearer secret-value",
					sourceAt: "2026-10-01T01:00:00Z",
					statusChangedAt: "2026-10-01T02:00:00Z",
				},
			] as never);
		const result = await client().listActivity({
			since: "2026-10-01T00:00:00Z",
			until: "2026-10-02T00:00:00Z",
			requests: { statuses: ["done"], order: "newest", limit: 20 },
		});
		expect(ledger).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: id,
				userId: "canonical-ada",
				statuses: ["done"],
				limit: 20,
				newestFirst: true,
			}),
		);
		expect(result.requests).toHaveLength(1);
		expect(JSON.stringify(result)).not.toContain("secret-value");
		expect(JSON.stringify(result)).not.toContain("never-share-this");
	});
});
