import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { beforeAll, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import type { SkillRun } from "@tedix/db/schema/cognitive";
import { workAttempts } from "@tedix/db/schema/work-attempts";
import { workItems } from "@tedix/db/schema/work-items";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { admittedTediDo } from "../tedi-do";
import { authorizeEvaluation } from "../../src/evaluation-context";
import {
	evaluationSessionKey,
	evaluationSystem,
} from "../../src/evaluation-prompts";
import type { ChatTurnParams } from "../../src/chat-turn-input";
import { toolFreeParent, toolFreeStats } from "./tool-free-fixtures";
import type { PiSynthesisFixture } from "./worker";

const owner = { tediId: "fixture-tedi", orgId: "fixture-org" };
const agents = "Keep organization information private.";

// The tedi's instructions live only in its Artifacts repo; serve AGENTS.md
// from a stubbed repo read instead of cloning one.
vi.mock("../../src/artifacts-git-read", async (load) => ({
	...(await load<typeof import("../../src/artifacts-git-read")>()),
	readFilesFromExistingRepoWithStatus: async (
		_artifacts: unknown,
		_accountId: string,
		_namespace: string,
		_tediId: string,
		paths: string[],
	) => ({
		repoFound: true,
		cloneOk: true,
		files: paths.map((path) => ({
			path,
			content: path === "AGENTS.md" ? agents : null,
			fileFound: path === "AGENTS.md",
		})),
	}),
}));

// evaluation-admission.test.ts reads the stored run from Postgres. These
// dispatch checks only need the pinned run the caller already owns.
const pinnedRuns = vi.hoisted(() => new Map<string, SkillRun>());
vi.mock("@tedix/db/queries/skill-runs/reports", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/skill-runs/reports")>()),
	getSkillRun: async (_db: unknown, id: string, orgId: string) => {
		const run = pinnedRuns.get(id);
		return run?.organizationId === orgId ? run : undefined;
	},
}));

const { DB, PI_SYNTHESIS } = env as unknown as {
	DB: D1Database;
	PI_SYNTHESIS: DurableObjectNamespace<PiSynthesisFixture>;
};
beforeAll(async () => {
	for (const table of [workItems, workAttempts])
		for (const ddl of tableDdl(table, { foreignKeys: false }))
			await DB.prepare(
				ddl
					.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
					.replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ")
					.replace(
						"CREATE UNIQUE INDEX ",
						"CREATE UNIQUE INDEX IF NOT EXISTS ",
					),
			).run();
});

for (const failure of [undefined, "artifact", "wrong-owner"] as const) {
	it(`attests evaluation dispatch without runtime admission (${failure ?? "success"})`, async () => {
		const id = crypto.randomUUID();
		const db = createDbClient(DB);
		const request = {
			policy: "isolated-evaluation-v1" as const,
			reviewedAgentsSha256: await sha256Hex(agents),
		};
		const workId = `work-${id}`;
		const attemptId = crypto.randomUUID();
		const now = new Date().toISOString();
		await db.insert(workItems).values({
			id: workId,
			orgId: owner.orgId,
			title: "Audit fixture",
			disposition: "accepted",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(workAttempts).values({
			id: attemptId,
			orgId: owner.orgId,
			workItemId: workId,
			executorType: "external_agent",
			executorId: "fixture-reviewer",
			executorSessionId: "fixture-session",
			externalSessionKey: "codex:fixture",
			runtimeState: "running",
			attemptNumber: 1,
			startedAt: now,
			heartbeatAt: now,
			expiresAt: "2999-01-01T00:00:00Z",
		});
		const params = {
			evaluationAdmission: {
				...request,
				skillRevision: 1,
				workAttemptId: attemptId,
				workExternalSessionKey: "codex:fixture",
			},
		};
		const skillId = `skill-${id}`;
		const workflowSource = "export default function workflow() {}";
		const workflowSourceHash = await sha256Hex(workflowSource);
		const run = {
			id,
			skillId,
			tediId: owner.tediId,
			organizationId: owner.orgId,
			workflowInstanceId: id,
			runtimeEnvironment: "production",
			status: "running",
			certification: true,
			executionEpoch: 0,
			skillRevision: 1,
			workflowSource,
			workflowSourceHash,
			workItemId: workId,
			params,
		} as unknown as SkillRun;
		pinnedRuns.set(id, run);
		const admission = {
			...authorizeEvaluation({
				request,
				run,
				...owner,
				workflowRunId: id,
				executionEpoch: 0,
			}),
			agents,
		};
		const stub = await getAgentByName(PI_SYNTHESIS, id);
		await runInDurableObject(stub, async (facet, ctx) => {
			const { storage } = ctx;
			const parent = admittedTediDo(
				ctx,
				failure === "wrong-owner" ? { ...owner, orgId: "other-org" } : owner,
			);
			parent.state.slug = "fixture";
			parent.env = {
				...env,
				DB,
				ENVIRONMENT: "production",
				GIT_SHA: "fixture-source",
				ARTIFACTS: {} as Artifacts,
				CF_ACCOUNT_ID: "fixture",
			};
			expect(parent.runtimeAdmission()).toBeNull();
			parent.getPlatformClient = async () => ({
				recordArtifact: async (artifact: { content: string }) => {
					if (failure === "artifact") throw new Error("artifact unavailable");
					await storage.put("actual-artifact", artifact);
				},
				recordRuntimeEvent: async (event: { kind: string }) => {
					await storage.put(`actual-event:${event.kind}`, event);
				},
			});
			Object.defineProperty(facet, "parent", {
				value: async () => ({
					...toolFreeParent(storage),
					recordEvaluationContext: parent.recordEvaluationContext.bind(parent),
					recordEvaluationModelReceipt:
						parent.recordEvaluationModelReceipt.bind(parent),
				}),
			});
			const runId = `${owner.tediId}:mcp:${id}`;
			const text = "Evaluate only this constant fixture input.";
			const turn: ChatTurnParams = {
				evaluation: admission,
				runId,
				sessionKey: evaluationSessionKey(runId),
				userText: text,
				userTs: 1,
				conversationId: `fixture:${id}`,
				clientRequestId: id,
			};
			parent.runWorkflow = async () => {
				await facet.configureSynthesisTurn({
					runId,
					sessionKey: turn.sessionKey,
					system: evaluationSystem(admission),
					evaluation: admission,
					modelRef: "workers-ai/@cf/synthesis-model",
					aigMetadata: owner,
				});
				await facet.runSynthesisTurn({ text: wrapUntrustedInput(text, "mcp") });
			};
			const execute = () =>
				parent.dispatchAdmittedChatWorkflow("CHAT_TURN_WORKFLOW", turn, {
					id,
					agentBinding: "TEDI_AGENT",
				});
			if (failure) {
				await expect(execute()).rejects.toThrow(
					failure === "artifact" ? /artifact unavailable/ : /certified/,
				);
				expect((await toolFreeStats(storage)).requests).toBe(0);
				expect(
					await storage.get("actual-event:step.completed"),
				).toBeUndefined();
				return;
			}

			await execute();
			const stats = await toolFreeStats(storage);
			expect(stats.requests).toBe(1);
			const artifact = await storage.get<{ content: string }>(
				"actual-artifact",
			);
			const capture = JSON.parse(artifact!.content);
			expect(capture.finalInput).toMatchObject({
				prompt: stats.prompts[0],
				tools: [],
			});
			expect(capture.finalInputSha256).toBe(
				await sha256Hex(JSON.stringify(capture.finalInput)),
			);
			expect(await storage.get("actual-event:step.completed")).toMatchObject({
				payload: {
					dispatched: true,
					finalInputSha256: capture.finalInputSha256,
					providerAttempt: capture.providerAttempt,
				},
			});
		});
	});
}

it("native journal serializes conflicting concurrent submissions without runtime admission", async () => {
	const stub = await getAgentByName(PI_SYNTHESIS, crypto.randomUUID());
	await runInDurableObject(stub, async (_facet, ctx) => {
		const start = vi.fn(async () => {});
		const parent = admittedTediDo(ctx, owner);
		parent.runWorkflow = start;
		const turn: ChatTurnParams = {
			runId: "same-run",
			sessionKey: "fixture",
			userText: "original",
			userTs: 1,
			conversationId: "fixture",
			clientRequestId: "request",
		};
		const options = { id: "native-id", agentBinding: "TEDI_AGENT" as const };
		const submit = (host: typeof parent, input: ChatTurnParams) =>
			host.dispatchAdmittedChatWorkflow("CHAT_TURN_WORKFLOW", input, options);
		const results = await Promise.allSettled([
			submit(parent, turn),
			submit(parent, { ...turn, userText: "changed" }),
		]);
		expect(results).toMatchObject([
			{ status: "fulfilled" },
			{ status: "rejected", reason: { failure: "original_dispatch_changed" } },
		]);

		const reopened = admittedTediDo(ctx, owner);
		reopened.runWorkflow = start;
		await submit(reopened, turn);
		expect(start).toHaveBeenCalledTimes(1);
	});
});
