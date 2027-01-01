import { crc32 } from "node:zlib";
import { eq, asc } from "drizzle-orm";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { setProviderKey } from "@tedix/api-contract/utils/runner-providers";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { appendRunnerPolicyRevision } from "@tedix/db/queries/runner-policy";
import { encryptSecret } from "@tedix/db/utils/secrets-encryption";
import { organizations, auditEvents } from "@tedix/db/schema-pg/tables/access";
import {
	billingPlanVersions,
	billingAccounts,
	billingUsageReservations,
} from "@tedix/db/schema-pg/tables/billing";
import { harnessSubjectTraceBundles } from "@tedix/db/schema-pg/tables/evaluations";
import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	kernelConversations,
} from "@tedix/db/schema-pg/tables/kernel";
import { policyPacks } from "@tedix/db/schema-pg/tables/organizations";
import { providerExecutionAttempts } from "@tedix/db/schema-pg/tables/routing";
import {
	tediCallCosts,
	tediApprovalRequests,
	tedis,
	tediRuntimeEvents,
} from "@tedix/db/schema-pg/tables/tedis";
import { workItems, workAttempts } from "@tedix/db/schema-pg/tables/work";
import "./__tests__/kernel-runtime-work-mocks";
import * as skillLookups from "@tedix/db/queries/cognitive/skill-lookups";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { predictAgentRunId } from "./kernel/runtime-shared";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";
import { proposeRepoCommitImpl } from "./kernel-runtime/codemode-repo-proposals";
import { resolveKernelWorkstationAttachWorkOrder } from "./kernel-runtime/workstation-attach";
import { settleHomeToolWriteApproval } from "./kernel/write-approval-settlement";
import { createApiPostgresFixture } from "./__tests__/api-postgres";

import {
	ORG_ID,
	childRuntimeEvent,
	NATIVE_EXECUTION_REQUIREMENT,
	normalizeKernelConversationInsert,
	normalizeKernelRuntimeEventInsert,
	normalizeKernelRuntimeRunInsert,
	normalizeWorkItemInsert,
	runningWorkAttempt,
	createKernelRuntimeDb,
	createContext,
	createKernelRuntimeClient,
} from "./__tests__/kernel-runtime-db";

async function seedAcceptedWork(
	db: Awaited<ReturnType<typeof createKernelRuntimeDb>>,
	overrides: Partial<Parameters<typeof normalizeWorkItemInsert>[0]> = {},
) {
	const item = normalizeWorkItemInsert({
		id: crypto.randomUUID(),
		orgId: ORG_ID,
		title: "Existing coding task",
		disposition: "accepted",
		workKind: "coding",
		accountableOwnerType: "tedi",
		accountableOwnerId: "tedi-cto-agent",
		workClass: "maintenance",
		purposeExceptionExpiresAt: "2099-01-01T00:00:00.000Z",
		createdAt: "2026-07-21T00:00:00.000Z",
		...overrides,
	});
	await db.seed(workItems, [item]);
	return item.id;
}

afterEach(() => {
	kernelRuntimeTestHooks.setDelegateRunnerForTest(null);
	kernelRuntimeTestHooks.setKernelForTest(null);
	kernelRuntimeTestHooks.setKernelWriteExecutorForTest(null);
});

// Bedrock ConverseStream frames each JSON event with typed headers and CRCs.
function bedrockFrame(event: string, payload: object) {
	const headers = Buffer.concat(
		(
			[
				[":message-type", "event"],
				[":event-type", event],
			] as const
		).flatMap(([key, value]) => [
			Buffer.from([key.length]),
			Buffer.from(key),
			Buffer.from([7, 0, value.length]),
			Buffer.from(value),
		]),
	);
	const body = Buffer.from(JSON.stringify(payload));
	const frame = Buffer.alloc(16 + headers.length + body.length);
	frame.writeUInt32BE(frame.length, 0);
	frame.writeUInt32BE(headers.length, 4);
	frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
	headers.copy(frame, 12);
	body.copy(frame, 12 + headers.length);
	frame.writeUInt32BE(crc32(frame.subarray(0, -4)), frame.length - 4);
	return frame;
}

it.each([
	{
		providerId: "key/aws-bedrock",
		modelRef: "aws-bedrock/us.anthropic.claude-haiku-5-5",
		url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-haiku-5-5/converse-stream",
	},
	{
		providerId: "key/workers-ai",
		modelRef: "workers-ai/@cf/zai-org/glm-5.3",
		url: "https://api.cloudflare.com/client/v4/accounts/00000000000000000000000000000001/ai/v1/chat/completions",
	},
	{
		providerId: "gateway/acme",
		modelRef: "gateway/acme/acme/small",
		url: "https://gateway.example.test/v1/chat/completions",
	},
])(
	"answers in Home on $providerId without Tedix's gateway, picked and as background",
	async ({ providerId, modelRef, url }) => {
		const core = await createApiPostgresFixture();
		await core.seed(organizations, [
			{ id: ORG_ID, name: ORG_ID, slug: ORG_ID },
		]);
		await core.seed(billingPlanVersions, [
			{
				id: "test-plan",
				planKey: "growth",
				name: "Test plan",
				version: 1,
				status: "active",
				effectiveAt: "2026-01-01T00:00:00.000Z",
				maxTedis: 5,
				maxCronJobsPerTedi: 3,
				maxIterationsPerTask: 25,
			},
		]);
		await core.seed(billingAccounts, [
			{
				organizationId: ORG_ID,
				planVersionId: "test-plan",
				status: "active",
				billingMode: "stripe",
				periodStart: "2026-01-01T00:00:00.000Z",
				periodEnd: "2100-01-01T00:00:00.000Z",
			},
		]);
		const env = {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			SECRETS_MASTER_KEY: btoa("a".repeat(32)),
		};
		const bedrock = providerId === "key/aws-bedrock";
		const workersAi = providerId === "key/workers-ai";
		const base = {
			...platformRunnerPolicy,
			tedixCredits: "off" as const,
			providers: platformRunnerPolicy.providers,
		};
		const policy =
			bedrock || workersAi
				? setProviderKey(base, {
						id: providerId,
						name: providerId,
						enabled: true,
						apiKey: bedrock
							? {
									vendor: "aws-bedrock",
									region: "us-east-1",
									accountId: "111122223333",
									secretRef: "TEST_KEY",
								}
							: {
									vendor: "workers-ai",
									accountId: "00000000000000000000000000000001",
									secretRef: "TEST_KEY",
								},
					})
				: {
						...base,
						providers: {
							...base.providers,
							"gateway/acme": {
								kind: "gateway" as const,
								name: "Acme",
								billing: "Own gateway",
								enabled: true,
								gateway: {
									type: "openai-compatible" as const,
									baseUrl: "https://gateway.example.test/v1",
									keySecretRef: "TEST_KEY",
								},
								models: { "acme/small": {} },
							},
						},
					};
		await appendRunnerPolicyRevision(core.db, {
			organizationId: ORG_ID,
			expectedRevision: 0,
			policy: { ...policy, backgroundModelRef: modelRef },
			updatedAt: "2026-01-01T00:00:00.000Z",
			updatedBy: "test",
			newSecrets: [
				{
					name: "TEST_KEY",
					hint: "test",
					encryptedValue: await encryptSecret(
						env.SECRETS_MASTER_KEY,
						ORG_ID,
						bedrock
							? "AKIAFICTIONALKEY0:fictional-secret-value"
							: "fictional-token",
					),
				},
			],
		});
		await core.seed(policyPacks, [
			{
				name: "Model catalog",
				slug: "model-catalog",
				scope: "system",
				status: "active",
				publishedAt: "2026-01-01T00:00:00.000Z",
				publishedBy: "test",
				definition: {
					modelCatalog: modelCatalogConfig([
						modelCatalogEntry("azure-openai/sample-unwired"),
						...(bedrock || workersAi ? [modelCatalogEntry(modelRef)] : []),
					]),
				},
			},
		]);
		const answer = "The answer is four.";
		const content = JSON.stringify({
			routeKind: "answer_in_home",
			answer,
			confidence: 1,
			details: null,
		});
		const sent = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (target, init) => {
				if (String(target) !== url)
					throw new Error(`Unexpected provider URL: ${target}`);
				const headers = new Headers(init?.headers);
				expect(headers.has("cf-aig-authorization")).toBe(false);
				expect(headers.get("authorization")).toMatch(
					bedrock ? /^AWS4-HMAC-SHA256 / : /^Bearer fictional-token$/,
				);
				const usage = { prompt_tokens: 5, completion_tokens: 3 };
				if (bedrock)
					return new Response(
						Buffer.concat([
							bedrockFrame("contentBlockDelta", {
								contentBlockIndex: 0,
								delta: { text: content },
							}),
							bedrockFrame("contentBlockStop", { contentBlockIndex: 0 }),
							bedrockFrame("messageStop", { stopReason: "end_turn" }),
							bedrockFrame("metadata", {
								usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
							}),
						]),
						{
							headers: { "content-type": "application/vnd.amazon.eventstream" },
						},
					);
				if (workersAi)
					return Response.json({
						choices: [{ message: { content }, finish_reason: "stop" }],
						usage,
					});
				return new Response(
					[
						{ choices: [{ index: 0, delta: { content } }] },
						{
							choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
							usage,
						},
					]
						.map((event) => `data: ${JSON.stringify(event)}\n\n`)
						.join("") + "data: [DONE]\n\n",
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			});
		const context = createContext(core.db, { env });
		const client = createKernelRuntimeClient(context);
		try {
			await withCoreStore(env, async () => {
				await expect(
					client.enqueueMessage({
						content: "What is two plus two?",
						modelRef: "azure-openai/sample-unwired",
					}),
				).rejects.toMatchObject({
					code: "FORBIDDEN",
					message: "Selected model is not available for this organization",
				});
				expect(sent).not.toHaveBeenCalled();
				for (const pick of [true, false]) {
					const result = await client.enqueueMessage({
						conversationId: "home:kernel-steering:own-providers",
						content: "What is two plus two?",
						...(pick ? { modelRef } : {}),
					});
					expect(result).toMatchObject({
						status: "completed",
						assistantMessage: { content: answer },
					});
					expect(
						await core.read(providerExecutionAttempts, {
							where: eq(providerExecutionAttempts.runId, result.run.id),
						}),
					).toEqual([
						expect.objectContaining({
							organizationId: ORG_ID,
							providerKeyId: providerId,
							settlementMode: "external",
							billingReservationId: null,
							gatewayId: null,
						}),
					]);
				}
				await Promise.all(context.waitUntilPromises);
			});
			expect(sent).toHaveBeenCalledTimes(2);
			const usage = await core.read(tediCallCosts);
			const executions = await core.read(providerExecutionAttempts);
			expect(usage.map((row) => row.executionId).sort()).toEqual(
				executions.map((execution) => execution.id).sort(),
			);
			for (const row of usage) {
				expect(row).toMatchObject({
					orgId: ORG_ID,
					billingReservationId: null,
					inputTokens: 5,
					outputTokens: 3,
					success: true,
				});
			}
			expect(await core.read(billingUsageReservations)).toEqual([]);
		} finally {
			sent.mockRestore();
		}
	},
);

describe("enqueueMessage routing composition (needs × capability)", () => {
	it.each([
		{ delegateToTediId: "tedi-cto-agent" },
		{ executionPolicy: "observe_only" as const },
	])(
		"members cannot force dispatch or override execution policy: %j",
		async (input) => {
			const db = await createKernelRuntimeDb();
			const client = createKernelRuntimeClient({
				...createContext(db, { userSub: "member-1" }),
				authType: "user",
				apiKey: undefined,
				userRole: "member",
			});
			const runner = vi.fn();
			kernelRuntimeTestHooks.setDelegateRunnerForTest(runner);
			await expect(
				client.enqueueMessage({
					conversationId: "home:test",
					content: "Research",
					...input,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(runner).not.toHaveBeenCalled();
			expect(await db.read(tediApprovalRequests)).toHaveLength(0);
		},
	);

	it("refuses forced delegation to a tedi from another organization", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(tedis, [
			{
				id: "foreign-tedi",
				name: "Foreign tedi",
				slug: "foreign-tedi",
				organizationId: "foreign-org",
			},
		]);
		await db.seedPersonChats("admin-1");
		const client = createKernelRuntimeClient({
			...createContext(db, { userSub: "admin-1" }),
			authType: "user",
			apiKey: undefined,
			userRole: "admin",
		});
		const runner = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(runner);

		await expect(
			client.enqueueMessage({
				conversationId: "home:test",
				content: "Do not dispatch",
				delegateToTediId: "foreign-tedi",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(runner).not.toHaveBeenCalled();
		expect(await db.read(workAttempts)).toHaveLength(0);
	});

	it("reuses an existing Work Item for native delegation without creating a wrapper", async () => {
		const db = await createKernelRuntimeDb();
		const workItemId = await seedAcceptedWork(db);
		const client = createKernelRuntimeClient(createContext(db));
		const delegateRunner = vi.fn(
			async (input: {
				childRunId: string;
				content: string;
				metadata: Record<string, unknown>;
			}) => ({
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);

		await client.enqueueMessage({
			conversationId: "home:test",
			content: "Implement the remaining graph lens",
			delegateToTediId: "tedi-cto-agent",
			idempotencyKey: "comp-test-existing-native",
			metadata: { workItemId },
		});

		expect(await db.read(workItems)).toHaveLength(1);
		expect(await db.read(workAttempts)).toHaveLength(1);
		expect((await db.read(workAttempts))[0]).toMatchObject({
			workItemId,
			executorId: "tedi-cto-agent",
		});
		expect(delegateRunner).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				content: expect.stringContaining(`Work Item: ${workItemId}`),
				metadata: expect.objectContaining({
					workItemId,
					executionSurface: "native",
				}),
			}),
		);
		expect(await db.read(tediApprovalRequests)).toHaveLength(0);
	});

	it("fails closed when the requested canonical Work Item belongs to another tedi", async () => {
		const db = await createKernelRuntimeDb();
		const workItemId = await seedAcceptedWork(db, {
			accountableOwnerId: "tedi-cpo",
		});
		const client = createKernelRuntimeClient(createContext(db));
		const delegateRunner = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);

		await expect(
			client.enqueueMessage({
				conversationId: "home:test",
				content: "Take somebody else's item",
				delegateToTediId: "tedi-cto-agent",
				idempotencyKey: "comp-test-existing-conflict",
				metadata: { workItemId },
			}),
		).rejects.toThrow(`Work Item ${workItemId} is unavailable`);
		expect(await db.read(workItems)).toHaveLength(1);
		expect(await db.read(workAttempts)).toHaveLength(0);
		expect(delegateRunner).not.toHaveBeenCalled();
	});

	it("holds workstation-bound Work for approval before dispatch", async () => {
		const db = await createKernelRuntimeDb();
		const context = createContext(db) as BaseContext & {
			waitUntilPromises: Promise<unknown>[];
		};
		const workItemId = await seedAcceptedWork(db, {
			metadata: {
				executionRequirement: {
					surface: "workstation",
					requiredCapabilities: ["repository_read", "repository_edit", "tests"],
					fallbackSurface: null,
					prohibitedSurfaces: ["native", "managed_job"],
					satisfiable: true,
					reason: "canonical repository Work Item requirement",
				},
			},
		});
		const client = createKernelRuntimeClient(context);
		const delegateRunner = vi.fn(
			async (input: { childRunId: string; content: string }) => ({
				childRunId: input.childRunId,
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);

		const result = await client.enqueueMessage({
			conversationId: "home:test",
			content: "Write and run a migration script in the repo",
			delegateToTediId: "tedi-cto-agent",
			idempotencyKey: "comp-test-b",
			metadata: { needsEmbodiedSurface: true, workItemId },
		});
		await Promise.all(context.waitUntilPromises);

		expect(delegateRunner).not.toHaveBeenCalled();
		expect(result.status).toBe("requires_approval");
		expect(await db.read(workAttempts)).toMatchObject([
			{ workItemId, executorId: "tedi-cto-agent", runtimeState: "running" },
		]);
		expect(await db.read(tediApprovalRequests)).toMatchObject([
			{
				actionType: "workstation.attach",
				tediId: "tedi-cto-agent",
			},
		]);
		expect(await db.read(harnessSubjectTraceBundles)).toHaveLength(1);
		const trace = (await db.read(harnessSubjectTraceBundles))[0]!;
		expect(trace).toMatchObject({
			runId: result.run.id,
			outcome: "escalated",
			metadata: {
				bodyExecutionResult: {
					structuredResult: {
						approvalRequestId: (await db.read(tediApprovalRequests))[0]!.id,
					},
				},
			},
		});
		expect(
			(await db.read(kernelRuntimeEvents))
				.filter((event) => trace.eventIds.includes(event.id))
				.map((event) => event.kind),
		).toEqual(["message.completed", "approval.requested"]);
	});

	it("retryRun creates a fresh run with the full request and canonical Work Item", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient({
			...createContext(db, { userSub: "retry-operator" }),
			authType: "user",
			apiKey: undefined,
			userRole: "owner",
		});
		const failedRunId = "retry-test-failed-1";
		const childRunId = "child-failed-1";
		const conversationId = "home:retry-test";
		const delegatedTediId = "tedi-cpo";
		const workItemId = "11111111-1111-4111-8111-111111111111";
		const originalRequest = `Please run the quarterly capacity analysis for Q3.\n${"Scope context. ".repeat(300)}\nAcceptance: retain the independent oracle and both merge parents.`;
		const delegationWorkOrder = {
			workItemId,
			objective: "Run the quarterly capacity analysis",
			sourceContent: "Please run the quarterly…",
		};
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: failedRunId,
				organizationId: ORG_ID,
				conversationId,
				status: "failed",
				delegatedTediId,
				childRunId,
				runtimeMetadata: { requiredProofKind: "code" },
				metadata: { delegationWorkOrder },
			}),
		]);
		await db.seed(tediRuntimeEvents, [
			childRuntimeEvent({
				id: "terminal-child",
				createdAt: "2026-06-20T08:01:00.000Z",
				kind: "run.failed",
				runId: childRunId,
				tediId: delegatedTediId,
				payload: { status: "failed" },
			}),
		]);

		const delegateRunner = vi.fn(
			async (input: { childRunId: string; delegateToTediId: string }) => ({
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);

		await expect(client.retryRun({ runId: failedRunId })).rejects.toThrow(
			/original request is unavailable/,
		);
		expect(delegateRunner).not.toHaveBeenCalled();
		expect(await db.read(kernelRuntimeRuns)).toHaveLength(1);
		await db.seed(kernelRuntimeEvents, [
			normalizeKernelRuntimeEventInsert({
				id: "original-request",
				organizationId: ORG_ID,
				conversationId,
				runId: failedRunId,
				kind: "message.received",
				payload: { role: "user", content: originalRequest },
			}),
		]);
		const result = await client.retryRun({ runId: failedRunId });

		expect(delegateRunner).toHaveBeenCalledTimes(1);
		const dispatch = delegateRunner.mock.calls[0]?.[0];
		expect(dispatch?.content).toContain(originalRequest);
		expect(dispatch).toMatchObject({
			context: {
				authType: "service-binding",
				descopeUserId: "retry-operator",
			},
			delegateToTediId: delegatedTediId,
			metadata: {
				workItemId,
				requiredProofKind: "code",
				retriedFromRunId: failedRunId,
			},
		});
		expect(await db.read(kernelRuntimeRuns)).toMatchObject([
			{ id: failedRunId, status: "failed" },
			{
				id: result.newRunId,
				status: "queued",
				metadata: { retriedFromRunId: failedRunId },
			},
		]);
		expect(await db.read(auditEvents)).toContainEqual(
			expect.objectContaining({
				action: "kernel.run.retried",
				resourceId: result.newRunId,
			}),
		);
	});

	it.each([
		["no target", { delegatedTediId: null }],
		["no work order", { metadata: {} }],
		["a live run", { status: "running" }],
	] as const)("retryRun refuses a run with %s", async (_label, overrides) => {
		const db = await createKernelRuntimeDb();
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "retry-refused",
				organizationId: ORG_ID,
				conversationId: "home:retry-test",
				status: "failed",
				delegatedTediId: "tedi-cpo",
				metadata: {
					delegationWorkOrder: { objective: "Summarize the threads" },
				},
				...overrides,
			}),
		]);
		const runner = vi.fn();
		kernelRuntimeTestHooks.setDelegateRunnerForTest(runner);
		const client = createKernelRuntimeClient(createContext(db));

		await expect(
			client.retryRun({ runId: "retry-refused" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(runner).not.toHaveBeenCalled();
		expect(await db.read(kernelRuntimeRuns)).toHaveLength(1);
	});
});

describe("proposeRepoCommit + settle-guard", () => {
	const commit = {
		tediId: "tedi-cpo",
		conversationId: "home:repo-test",
		owner: "tedix",
		repo: "ops",
		baseRef: "a".repeat(40),
		branch: "feat/add-widget",
		message: "add widget",
		openPr: false,
		prBase: null,
		changeSummary: {
			fileCount: 2,
			addedOrModified: ["src/widget.ts", "src/widget.test.ts"],
			deleted: [],
			totalBytes: 1024,
		},
		executionLedgerId: "exec-ledger-guard",
		riskTier: "low" as const,
	};

	it.each([{}, { changeFingerprint: "not-a-sha" }])(
		"records a null commit fingerprint when the caller sends %j",
		async (input) => {
			const db = await createKernelRuntimeDb();
			await proposeRepoCommitImpl(createContext(db), {
				...commit,
				orgId: ORG_ID,
				revisionExpectation: {
					baseSha: commit.baseRef,
					targetSha: null,
					exactTreeValidation: {
						version: "v1",
						baseSha: commit.baseRef,
						resultTreeSha: "b".repeat(40),
						orderedChangesDigest: "c".repeat(64),
						gateRecipeDigest: "d".repeat(64),
						processId: "test-check",
						terminalEvidenceRef: "r2://test/check/evidence.json",
						exitCode: 0,
					},
				},
				...input,
			});
			expect((await db.read(tediApprovalRequests))[0]?.payload).toMatchObject({
				changeFingerprint: null,
			});
		},
	);

	it("settling a repo commit signals the runtime instead of calling the write executor", async () => {
		const db = await createKernelRuntimeDb();
		const runtimeFetch = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({ ok: true, drained: true }),
		);
		const context = createContext(db, {
			env: {
				TEDI_SERVICE: { fetch: runtimeFetch },
			},
		});

		const executor = vi.fn(async () => ({ ok: true as const, data: {} }));
		kernelRuntimeTestHooks.setKernelWriteExecutorForTest(
			executor as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelWriteExecutorForTest
			>[0],
		);

		const fakeApproval = {
			id: "approval-rc-guard",
			tediId: "tedi-cpo",
			orgId: ORG_ID,
			actionType: "home.tool_write",
			description: "Commit 1 file(s) to tedix/ops@feat/add-widget",
			payload: {
				...commit,
				kind: "repo_commit_write",
				organizationId: ORG_ID,
				homeRunId: null,
			},
			status: "approved" as const,
			createdAt: "2026-06-21T10:00:00.000Z",
			expiresAt: "2026-06-22T10:00:00.000Z",
			resolvedAt: "2026-06-21T10:01:00.000Z",
			resolvedBy: "policy",
			resolution: "policy-trusted low-risk write repo:repo_commit",
			workflowId: null,
		};

		await settleHomeToolWriteApproval(context, {
			approval: fakeApproval,
			status: "approved",
		});
		await Promise.all(context.waitUntilPromises);

		expect(runtimeFetch).toHaveBeenCalledTimes(1);
		const [url, init] = runtimeFetch.mock.calls[0]!;
		expect(String(url)).toContain("/__internal/repo-commit/drain");
		expect(init.method).toBe("POST");
		expect(new Headers(init.headers).get("X-Service-Binding")).toBe("true");
		expect(JSON.parse(String(init.body))).toMatchObject({
			approvalRequestId: fakeApproval.id,
			executionLedgerId: commit.executionLedgerId,
			status: "approved",
		});
		expect(executor).not.toHaveBeenCalled();
	});
});

it("refuses to enqueue an operator command after leading skill references", async () => {
	const db = await createKernelRuntimeDb();
	const client = createKernelRuntimeClient(createContext(db));
	await expect(
		client.enqueueMessage({
			conversationId: "home:test",
			content: "/skill deploy-runbook\n/skill audit-costs\n\n/cancel abc",
		}),
	).rejects.toThrow(/operator command, not a message/);
	expect(await db.read(kernelRuntimeRuns)).toHaveLength(0);
	expect(await db.read(workItems)).toHaveLength(0);
});

it("refuses an unreadable skill reference before enqueuing the turn", async () => {
	const read = vi
		.spyOn(skillLookups, "getSkillEntryBySlug")
		.mockResolvedValue(undefined);
	try {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.enqueueMessage({
				conversationId: "home:test",
				content: "/skill ghost\n\nship the widget",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(await db.read(kernelRuntimeRuns)).toHaveLength(0);
	} finally {
		read.mockRestore();
	}
});

describe("workstation admission runtime identity", () => {
	async function fixture(automatic: boolean) {
		const db = await createKernelRuntimeDb();
		const [target] = await db.pg
			.update(tedis)
			.set({
				isolateAgentId: "cto-rebind-1782139014003",
				runtimeStatus: "running",
			})
			.where(eq(tedis.id, "tedi-cto-agent"))
			.returning();
		const context = createContext(db, {
			...(automatic ? { userSub: "operator-1" } : {}),
		}) as BaseContext & { waitUntilPromises: Promise<unknown>[] };
		const client = createKernelRuntimeClient(context);
		const workItemId = await seedAcceptedWork(db);
		const delegateRunner = vi.fn(
			async (input: { childRunId: string; delegateToTediId: string }) => ({
				childRunId: predictAgentRunId({
					clientRequestId: input.childRunId,
					tediId: input.delegateToTediId,
				}),
				status: "queued" as const,
			}),
		);
		kernelRuntimeTestHooks.setDelegateRunnerForTest(delegateRunner);
		const enqueue = async (homeRunId: string) => {
			const result = await client.enqueueMessage({
				conversationId: "home:test",
				content: "Run the bounded native command",
				delegateToTediId: target.id,
				idempotencyKey: homeRunId,
				metadata: { requireWorkstation: true, workItemId },
			});
			await Promise.all(context.waitUntilPromises);
			return result;
		};
		const approve = async (homeRunId: string) => {
			const approval = (await db.read(tediApprovalRequests)).find(
				(row) =>
					(row.payload as { homeRunId?: string } | null)?.homeRunId ===
					homeRunId,
			)!;
			await db.pg
				.update(tediApprovalRequests)
				.set({ status: "approved" })
				.where(eq(tediApprovalRequests.id, approval.id));
			return resolveKernelWorkstationAttachWorkOrder(context, {
				approvalRequestId: approval.id,
				organizationId: ORG_ID,
				status: "approved",
			});
		};
		return {
			db,
			target,
			client,
			workItemId,
			delegateRunner,
			enqueue,
			approve,
		};
	}

	it("returns the same not-found error for out-of-org and missing workstation approvals", async () => {
		const f = await fixture(false);
		await f.enqueue("identity-approval-not-found");
		const approval = (await f.db.read(tediApprovalRequests))[0]!;
		await f.db.pg
			.update(tediApprovalRequests)
			.set({ orgId: "org-other", status: "approved" })
			.where(eq(tediApprovalRequests.id, approval.id));

		for (const approvalRequestId of [approval.id, crypto.randomUUID()]) {
			await expect(
				f.client.resolveDelegationWorkOrder({
					approvalRequestId,
					status: "approved",
				}),
			).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: "Approval request not found",
			});
		}
	});

	it("automatic dispatch admits the canonical runtime run before sending the unchanged delivery key", async () => {
		const f = await fixture(true);
		await f.enqueue("identity-auto");
		expect(await f.db.read(workAttempts)).toHaveLength(1);
		expect((await f.db.read(workAttempts))[0]).toMatchObject({
			runId: "tedi-cto-agent:mcp:identity-auto_workstation_tedi-cto-agent",
			executorType: "tedi",
			executorId: "tedi-cto-agent",
			orgId: ORG_ID,
		});
		expect(f.delegateRunner).toHaveBeenCalledTimes(1);
		expect(f.delegateRunner.mock.calls[0]![0].childRunId).toBe(
			"identity-auto:workstation:tedi-cto-agent",
		);
		expect(
			(await f.db.read(kernelRuntimeRuns)).find(
				(row) => row.id === "identity-auto",
			)?.childRunId,
		).toBe((await f.db.read(workAttempts))[0]!.runId);
	});

	it("returns conflict when the workstation approval has a different status", async () => {
		const f = await fixture(false);
		await f.enqueue("identity-approval-conflict");
		const approval = (await f.db.read(tediApprovalRequests))[0]!;
		await f.db.pg
			.update(tediApprovalRequests)
			.set({ status: "rejected" })
			.where(eq(tediApprovalRequests.id, approval.id));

		await expect(
			f.client.resolveDelegationWorkOrder({
				approvalRequestId: approval.id,
				status: "approved",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: 'Home work order approval is "rejected", not "approved"',
		});
	});

	it("approved attachment dispatch uses the original exact admission without replacing its Attempt", async () => {
		const f = await fixture(false);
		await f.enqueue("identity-approved");
		expect(f.delegateRunner).not.toHaveBeenCalled();
		const before = structuredClone((await f.db.read(workAttempts))[0]);
		const result = await f.approve("identity-approved");
		expect(await f.db.read(workAttempts)).toEqual([before]);
		expect(result.run.childRunId).toBe(before!.runId);
		expect(f.delegateRunner).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				childRunId: "identity-approved:workstation:tedi-cto-agent",
			}),
		);
	});

	it.each([
		"raw_run",
		"wrong_executor",
		"expired",
		"terminal_attempt",
		"terminal_home",
		"cross_org_target",
	] as const)(
		"approved attachment fails closed for %s without rewriting authority or dispatching",
		async (failure) => {
			const f = await fixture(false);
			const home = `identity-${failure}`;
			await f.enqueue(home);
			const attempt = (await f.db.read(workAttempts))[0]!;
			if (failure === "raw_run")
				attempt.runId = `${home}:workstation:tedi-cto-agent`;
			if (failure === "wrong_executor") attempt.executorId = "tedi-cpo";
			if (failure === "expired") attempt.expiresAt = "2000-01-01T00:00:00.000Z";
			if (failure === "terminal_attempt") {
				attempt.runtimeState = "finished";
				attempt.outcome = "succeeded";
				attempt.finishedAt = attempt.startedAt;
			}
			if (failure === "terminal_home")
				await f.db.pg
					.update(kernelRuntimeRuns)
					.set({ status: "canceled" })
					.where(eq(kernelRuntimeRuns.id, home));
			if (failure === "cross_org_target") {
				await f.db.seed(tedis, [
					{
						id: "foreign-tedi",
						name: "Foreign tedi",
						slug: "foreign-tedi",
						organizationId: "other-org",
					},
				]);
				const [approval] = await f.db.read(tediApprovalRequests);
				await f.db.pg
					.update(tediApprovalRequests)
					.set({
						payload: {
							...(approval!.payload as Record<string, unknown>),
							delegateToTediId: "foreign-tedi",
						},
					})
					.where(eq(tediApprovalRequests.id, approval!.id));
			}
			await f.db.pg
				.update(workAttempts)
				.set(attempt)
				.where(eq(workAttempts.id, attempt.id));
			const before = structuredClone(await f.db.read(workAttempts));
			const homeBefore = structuredClone(
				(await f.db.read(kernelRuntimeRuns)).find((row) => row.id === home),
			);
			if (failure === "cross_org_target") {
				await expect(f.approve(home)).rejects.toMatchObject({
					code: "NOT_FOUND",
					message: "Delegated tedi not found",
				});
			} else {
				await expect(f.approve(home)).rejects.toThrow();
			}
			expect(f.delegateRunner).not.toHaveBeenCalled();
			expect(await f.db.read(workAttempts)).toEqual(before);
			expect(
				(await f.db.read(kernelRuntimeRuns)).find((row) => row.id === home),
			).toEqual(homeBefore);
		},
	);

	it.each([
		[
			"a raw delivery key",
			"identity-reentry:workstation:tedi-cto-agent",
			"2099-01-01T00:00:00.000Z",
		],
		[
			"a missing expiry",
			"tedi-cto-agent:mcp:identity-reentry_workstation_tedi-cto-agent",
			null,
		],
		[
			"a malformed expiry",
			"tedi-cto-agent:mcp:identity-reentry_workstation_tedi-cto-agent",
			"not-a-date",
		],
	] as const)(
		"automatic reentry rejects an Attempt with %s without changing it",
		async (_label, runId, expiresAt) => {
			const f = await fixture(true);
			const attempt = {
				...runningWorkAttempt(f.workItemId, f.target.id, runId),
				admissionId: "existing-admission",
				expiresAt,
			};
			await f.db.seed(workAttempts, [attempt]);
			const before = structuredClone(attempt);
			await expect(f.enqueue("identity-reentry")).rejects.toThrow(
				/exact admitted runtime run/,
			);
			expect(f.delegateRunner).not.toHaveBeenCalled();
			expect(await f.db.read(workAttempts)).toEqual([before]);
		},
	);

	it("a valid expired Attempt permits fresh canonical admission without rewriting history", async () => {
		const f = await fixture(true);
		const expired = {
			...runningWorkAttempt(
				f.workItemId,
				f.target.id,
				"identity-expired:workstation:tedi-cto-agent",
			),
			admissionId: "old-admission",
			expiresAt: "2000-01-01T00:00:00.000Z",
			// The lease sweep has already closed it, as the active-Attempt index requires.
			runtimeState: "expired",
			outcome: "expired",
			finishedAt: "2000-01-01T00:00:00.000Z",
		};
		await f.db.seed(workAttempts, [expired]);
		const before = structuredClone(expired);
		await f.enqueue("identity-expired");
		const attempts = await f.db.read(workAttempts, {
			orderBy: [asc(workAttempts.attemptNumber)],
		});
		expect(attempts).toHaveLength(2);
		expect(attempts[0]).toEqual(before);
		expect(attempts[1]!.runId).toBe(
			"tedi-cto-agent:mcp:identity-expired_workstation_tedi-cto-agent",
		);
		expect(f.delegateRunner).toHaveBeenCalledTimes(1);
	});
});

describe("respondApproval — held Home delegation authority and agent review fence", () => {
	async function parkHeldDelegation(
		db: Awaited<ReturnType<typeof createKernelRuntimeDb>>,
		runId: string,
		agentReview?: Record<string, unknown>,
	) {
		kernelRuntimeTestHooks.setKernelForTest(
			vi.fn(async () => ({
				assistantContent: "I prepared a delegation to CPO.",
				route: {
					routeKind: "delegate_tedi" as const,
					rationale: "CPO owns product",
					risk: "high" as const,
					confidence: 0.9,
					effortClass: null,
					answer: null,
					targetTediId: "tedi-cpo",
					targetTediLabel: "CPO",
					toolIntent: null,
					workflowHint: null,
					clarifyingQuestion: null,
					evidenceExpectation: null,
				},
				delegation: {
					workOrder: {
						objective: "Review the roadmap",
						executionRequirement: NATIVE_EXECUTION_REQUIREMENT,
						outputContract: "Return a short summary",
						toolGuidance: [],
						boundaries: [],
						sourceContent: "Have CPO review the roadmap.",
						targetTediId: "tedi-cpo",
						targetTediLabel: "CPO",
					},
					decision: {
						canAutoDispatch: false,
						mode: "needs_approval",
						approvalRoute: "agent",
						reason: "route classified as high risk",
					},
					...(agentReview ? { agentReview } : {}),
				},
			})) as unknown as Parameters<
				typeof kernelRuntimeTestHooks.setKernelForTest
			>[0],
		);
		await createKernelRuntimeClient(createContext(db)).enqueueMessage({
			conversationId: "home:test",
			content: "Have CPO review the roadmap.",
			idempotencyKey: runId,
		});
		kernelRuntimeTestHooks.setDelegateRunnerForTest(
			vi.fn(async (input: { childRunId: string }) => ({
				childConversationId: "agent:main:main",
				childRunId: input.childRunId,
				status: "queued" as const,
			})),
		);
	}

	const PENDING_REVIEW = {
		status: "pending",
		approverTediId: "tedi-cto",
		approverTediLabel: "CTO",
		proposalId: "proposal-1",
		workItemId: "wi-held-1",
		expiresAt: "2099-01-01T00:00:00.000Z",
	};

	it("refuses a tedi principal on the operator path", async () => {
		const db = await createKernelRuntimeDb();
		await parkHeldDelegation(db, "held-tedi-1");
		const client = createKernelRuntimeClient({
			...createContext(db),
			apiKey: undefined,
			authType: undefined,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": ORG_ID,
				"X-Tedix-Tedi-Scopes": "tedis:write tedis:read mcp:memory.admin",
				"X-Tedix-Tedi-Id": "tedi-cpo",
			}),
		});
		await expect(
			client.respondApproval({ runId: "held-tedi-1", decision: "approve" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Work approval plane"),
		});
		expect(await db.read(workItems)).toHaveLength(0);
	});

	it("returns CONFLICT on approve while the agent review is pending, but allows reject", async () => {
		const db = await createKernelRuntimeDb();
		await parkHeldDelegation(db, "held-pending-1", PENDING_REVIEW);
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.respondApproval({ runId: "held-pending-1", decision: "approve" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("awaiting CTO"),
		});
		expect(await db.read(workItems)).toHaveLength(0);

		const rejected = await client.respondApproval({
			runId: "held-pending-1",
			decision: "reject",
			note: "not now",
		});
		expect(rejected.run.status).toBe("canceled");
	});

	it.each([
		[
			"the review expired",
			{ ...PENDING_REVIEW, expiresAt: "2020-01-01T00:00:00.000Z" },
		],
		[
			"the approver declined",
			{ ...PENDING_REVIEW, status: "rejected", rationale: "frozen" },
		],
		[
			"the review was unavailable",
			{ ...PENDING_REVIEW, status: "unavailable", reason: "no tools" },
		],
	])("lets the operator approve once %s", async (_label, review) => {
		const db = await createKernelRuntimeDb();
		await parkHeldDelegation(db, "held-fallback-1", review);
		const result = await createKernelRuntimeClient(
			createContext(db),
		).respondApproval({ runId: "held-fallback-1", decision: "approve" });
		expect(result.run.status).toBe("queued");
	});
});

describe("readConversationEvents", () => {
	it("pages the conversation's run-free events and excludes run-scoped events", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(kernelConversations, [
			normalizeKernelConversationInsert({
				id: `${ORG_ID}:home:conv-events`,
				organizationId: ORG_ID,
				conversationId: "home:conv-events",
				lastMessageAt: "2026-07-22T19:00:00.000Z",
			}),
		]);
		await db.seed(kernelRuntimeEvents, [
			normalizeKernelRuntimeEventInsert({
				id: "evt-title",
				organizationId: ORG_ID,
				conversationId: "home:conv-events",
				kind: "conversation.updated",
				payload: { title: "Renamed" },
				createdAt: "2026-07-22T19:01:00.000Z",
			}),
			normalizeKernelRuntimeEventInsert({
				id: "evt-pin",
				organizationId: ORG_ID,
				conversationId: "home:conv-events",
				kind: "conversation.updated",
				payload: { pinned: true },
				createdAt: "2026-07-22T19:02:00.000Z",
			}),
			normalizeKernelRuntimeEventInsert({
				id: "evt-run",
				organizationId: ORG_ID,
				conversationId: "home:conv-events",
				runId: "home-run-1",
				kind: "run.started",
				createdAt: "2026-07-22T19:03:00.000Z",
			}),
		]);
		const result = await createKernelRuntimeClient(
			createContext(db),
		).readConversationEvents({ conversationId: "home:conv-events" });
		expect(result.events.map((event) => event.id)).toEqual([
			"evt-title",
			"evt-pin",
		]);
		expect(result.stream).toMatchObject({
			streamId: "home:conversation:home:conv-events",
			offset: 0,
			nextOffset: 2,
			closed: false,
		});
	});

	it("serves a deterministic terminal tombstone frame once the ledger is purged", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(kernelConversations, [
			normalizeKernelConversationInsert({
				id: `${ORG_ID}:home:deleted-conv`,
				organizationId: ORG_ID,
				conversationId: "home:deleted-conv",
				lastMessageAt: "2026-07-22T19:00:00.000Z",
				deletedAt: "2026-07-22T19:30:00.000Z",
			}),
		]);
		// No event rows: deleteConversation purged the ledger, leaving the
		// content-free tombstone the terminal frame is derived from.
		const result = await createKernelRuntimeClient(
			createContext(db),
		).readConversationEvents({ conversationId: "home:deleted-conv" });
		expect(result.events).toHaveLength(1);
		const frame = result.events[0];
		expect(frame).toMatchObject({
			kind: "conversation.updated",
			conversationId: "home:deleted-conv",
			createdAt: "2026-07-22T19:30:00.000Z",
		});
		expect(frame?.id).toContain("deleted:2026-07-22T19:30:00.000Z");
		expect(frame?.payload).toMatchObject({
			conversation: { deletedAt: "2026-07-22T19:30:00.000Z" },
		});
		expect(result.stream).toMatchObject({
			offset: 0,
			nextOffset: 1,
			closed: true,
			terminalEventId: frame?.id,
		});
	});
});
