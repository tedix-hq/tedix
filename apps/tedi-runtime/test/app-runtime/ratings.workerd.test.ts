import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import { appRuntimeCodeDigest } from "@tedix/api-contract/utils/app-runtime";
import type { WorkspaceAppHostDO } from "../../src/workspace-app-host-do";

describe("app ratings in Worker Loader", () => {
	it("lets a use reviewer persist ratings with manifest config in an isolated app", async () => {
		const workspaceId = crypto.randomUUID();
		const host = (
			env as unknown as {
				WORKSPACE_APP_HOST: DurableObjectNamespace<WorkspaceAppHostDO>;
			}
		).WORKSPACE_APP_HOST.getByName(`fictional-org:${workspaceId}`);
		const files = {
			"client.js": "",
			"server.js": `
export class App {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async rate(input) {
    const ratings = this.ctx.storage.kv.get('ratings') ?? {};
    const saved = { decision: input.decision, tags: input.tags.filter(tag => this.env.CONFIG.settings.tags.includes(tag)) };
    ratings[input.cardId] = saved;
    this.ctx.storage.kv.put('ratings', ratings);
    return saved;
  }
  ratings() { return this.ctx.storage.kv.get('ratings') ?? {}; }
}`,
		};
		const { token } = await mintWorkspaceAppSession("fictional-app-test-key", {
			organizationId: "fictional-org",
			workspaceId,
			gadgetId: crypto.randomUUID(),
			revisionId: crypto.randomUUID(),
			revision: 1,
			role: "use",
			principal: { kind: "user", id: "fictional-reviewer" },
			grants: [],
			codeDigest: await appRuntimeCodeDigest(files),
			config: { version: 1, settings: { tags: ["Relevant"] } },
		});
		const invocation = { session: token, files };
		expect(
			await host.call({ ...invocation, method: "ratings", args: [] }),
		).toEqual({});
		const saved = await host.call({
			...invocation,
			method: "rate",
			args: [
				{ cardId: "one", decision: "Hilfreich", tags: ["Relevant", "Unknown"] },
			],
		});
		expect(saved).toEqual({ decision: "Hilfreich", tags: ["Relevant"] });
		expect(
			await host.call({ ...invocation, method: "ratings", args: [] }),
		).toEqual({ one: saved });
	});

	it("keeps versioned opportunity feedback in the app for each signed reviewer", async () => {
		const workspaceId = crypto.randomUUID();
		const gadgetId = crypto.randomUUID();
		const revisionId = crypto.randomUUID();
		const host = (
			env as unknown as {
				WORKSPACE_APP_HOST: DurableObjectNamespace<WorkspaceAppHostDO>;
			}
		).WORKSPACE_APP_HOST.getByName(`fictional-org:${workspaceId}`);
		const files = {
			"client.js": "",
			"server.js": `
function feedbackKey(caller, opportunityId) {
  if (caller.principal.kind !== "user") throw new Error("Signed reviewer required");
  if (typeof opportunityId !== "string" || opportunityId.length < 1 || opportunityId.length > 80)
    throw new Error("Invalid opportunity");
  return "feedback:" + JSON.stringify([opportunityId, caller.principal.id]);
}

export class App {
  constructor(ctx, env) {
    this.kv = ctx.storage.kv;
    this.caller = env.CALLER;
  }

  readFeedback(opportunityId) {
    return this.kv.get(feedbackKey(this.caller, opportunityId)) ?? null;
  }

  saveFeedback({ opportunityId, operationId, decision }) {
    const key = feedbackKey(this.caller, opportunityId);
    if (typeof operationId !== "string" || operationId.length < 1 || operationId.length > 80 ||
        (decision !== "useful" && decision !== "not-useful"))
      throw new Error("Invalid feedback");

    const history = this.kv.get(key)?.history ?? [];
    const previous = history.find(entry => entry.operationId === operationId);
    if (previous) {
      if (previous.decision !== decision) return { error: "operation_id_conflict" };
      return previous;
    }
    if (history.length >= 100) throw new Error("Feedback history is full");

    const saved = {
      version: history.length + 1,
      operationId,
      decision,
      actor: this.caller.principal,
      savedAt: new Date().toISOString(),
    };
    // One synchronous write commits the version, its history and the retry receipt together.
    this.kv.put(key, { schemaVersion: 1, version: saved.version, history: [...history, saved] });
    return saved;
  }
}`,
		};
		const codeDigest = await appRuntimeCodeDigest(files);
		async function reviewer(id: string, appId = gadgetId) {
			const { token } = await mintWorkspaceAppSession(
				"fictional-app-test-key",
				{
					organizationId: "fictional-org",
					workspaceId,
					gadgetId: appId,
					revisionId,
					revision: 1,
					role: "use",
					principal: { kind: "user", id },
					grants: [],
					codeDigest,
				},
			);
			return {
				read: (opportunityId: string) =>
					host.call({
						session: token,
						files,
						method: "readFeedback",
						args: [opportunityId],
					}),
				save: (opportunityId: string, operationId: string, decision: string) =>
					host.call({
						session: token,
						files,
						method: "saveFeedback",
						args: [
							{
								opportunityId,
								operationId,
								decision,
								actor: { kind: "user", id: "client-supplied" },
								savedAt: "2000-01-01T00:00:00.000Z",
							},
						],
					}),
			};
		}

		const [first, second, sibling] = await Promise.all([
			reviewer("reviewer-one"),
			reviewer("reviewer-two"),
			reviewer("reviewer-one", crypto.randomUUID()),
		]);
		const before = Date.now();
		const [saved, duplicate] = await Promise.all([
			first.save("opportunity-one", "save-1", "useful"),
			first.save("opportunity-one", "save-1", "useful"),
		]);
		expect(duplicate).toEqual(saved);
		expect(saved).toEqual({
			version: 1,
			operationId: "save-1",
			decision: "useful",
			actor: { kind: "user", id: "reviewer-one" },
			savedAt: expect.any(String),
		});
		const savedAt = Date.parse((saved as { savedAt: string }).savedAt);
		expect(savedAt).toBeGreaterThanOrEqual(before);
		expect(savedAt).toBeLessThanOrEqual(Date.now());

		expect(await sibling.read("opportunity-one")).toBeNull();
		expect(await second.read("opportunity-one")).toBeNull();
		expect(await first.read("opportunity-two")).toBeNull();
		expect(
			await second.save("opportunity-one", "save-1", "not-useful"),
		).toMatchObject({ version: 1, actor: { id: "reviewer-two" } });
		expect(
			await first.save("opportunity-two", "save-1", "not-useful"),
		).toMatchObject({ version: 1, decision: "not-useful" });

		const updated = await first.save("opportunity-one", "save-2", "not-useful");
		expect(updated).toMatchObject({ version: 2, decision: "not-useful" });
		const reopened = await reviewer("reviewer-one");
		expect(await reopened.save("opportunity-one", "save-1", "useful")).toEqual(
			saved,
		);
		expect(
			await reopened.save("opportunity-one", "save-1", "not-useful"),
		).toEqual({ error: "operation_id_conflict" });
		expect(await reopened.read("opportunity-one")).toEqual({
			schemaVersion: 1,
			version: 2,
			history: [saved, updated],
		});
	});
});
