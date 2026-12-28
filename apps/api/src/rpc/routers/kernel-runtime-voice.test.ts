import { createRouterClient } from "@orpc/server";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import { kernelRuntimeEvents } from "@tedix/db/schema-pg/tables/kernel";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import type { TranscriptionResult } from "@tedix/voice/stt";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { createApiPostgresFixture } from "./__tests__/api-postgres";
import { kernelRuntimeContractRouter } from "./kernel-runtime";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";

const ORG_ID = "org-voice-test";

async function createVoiceTestDb() {
	const fixture = await createApiPostgresFixture();
	await fixture.seed(organizations, [
		{ id: ORG_ID, name: ORG_ID, slug: ORG_ID },
	]);
	await fixture.seed(tedis, [
		{
			id: "tedi-cto",
			name: "CTO",
			displayName: "CTO",
			slug: "cto",
			organizationId: ORG_ID,
			runtimeKind: "agent",
		},
	]);
	return Object.assign(fixture.db, {
		events: () => fixture.read(kernelRuntimeEvents),
	});
}

function createContext(
	db: Awaited<ReturnType<typeof createVoiceTestDb>>,
): BaseContext {
	const waitUntilPromises: Promise<unknown>[] = [];
	return {
		apiKey: {
			id: "api-key-voice",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["*"],
		},
		authType: "apikey",
		db: db as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			TEDIX_BILLING_SETTLEMENT_MODE: "external",
		} as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/kernel-runtime"),
		waitUntil: (promise) => {
			waitUntilPromises.push(promise);
		},
		waitUntilPromises,
	} as BaseContext & { waitUntilPromises: Promise<unknown>[] };
}

function createClient(context: BaseContext) {
	return createRouterClient(kernelRuntimeContractRouter, { context });
}

function audioAttachment() {
	return {
		content: "SGVsbG8=", // "Hello" in base64
		fileName: "voice.webm",
		mimeType: "audio/webm",
		type: "audio" as const,
	};
}

function makeKernel() {
	return vi.fn(async () => {
		return {
			assistantContent: "OK",
			route: {
				routeKind: "answer_in_home" as const,
				rationale: "voice test",
				risk: "low" as const,
				confidence: 0.9,
				effortClass: "single_read" as const,
				answer: "OK",
				targetTediId: null,
				targetTediLabel: null,
				toolIntent: null,
				workflowHint: null,
				clarifyingQuestion: null,
				evidenceExpectation: null,
			},
		};
	});
}

describe("kernel runtime — voice transcription in kernel path", () => {
	afterEach(() => {
		kernelRuntimeTestHooks.setTranscribeForTest(null);
		kernelRuntimeTestHooks.setKernelForTest(null);
	});

	it("substitutes kernel content with the transcript when an audio attachment is present", async () => {
		const sttResult: TranscriptionResult = {
			text: "Please schedule a meeting tomorrow",
			provider: "azure",
		};
		const transcribeSpy = vi.fn(async () => sttResult);
		kernelRuntimeTestHooks.setTranscribeForTest(transcribeSpy);

		const kernel = makeKernel();
		kernelRuntimeTestHooks.setKernelForTest(kernel);

		const db = await createVoiceTestDb();
		const client = createClient(createContext(db));

		await client.enqueueMessage({
			conversationId: "home:voice-1",
			content: " ",
			idempotencyKey: "voice-sub-1",
			attachments: [{ ...audioAttachment(), durationMs: 4200, size: 5 }],
		});

		expect(kernel).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				content: expect.stringContaining(sttResult.text),
			}),
		);
		expect(transcribeSpy).toHaveBeenCalledTimes(1);
		const received = (await db.events()).find(
			(event) => event.kind === "message.received",
		);
		expect(received?.payload).toMatchObject({
			role: "user",
			content: expect.stringContaining(sttResult.text),
			metadata: {
				voiceTranscript: {
					fileName: "voice.webm",
					mimeType: "audio/webm",
					provider: "azure",
					transcript: sttResult.text,
				},
			},
		});
		const messages = await client.readMessages({
			conversationId: "home:voice-1",
			limit: 5,
		});
		const userMessage = messages.messages.find(
			(message) => message.role === "user",
		);
		expect(userMessage).toMatchObject({
			content: expect.stringContaining(sttResult.text),
			attachments: [
				{
					content: "data:audio/webm;base64,SGVsbG8=",
					durationMs: 4200,
					fileName: "voice.webm",
					mimeType: "audio/webm",
					size: 5,
					type: "audio",
				},
			],
		});
	});

	it("fails soft on STT error — turn still runs with an error note in content", async () => {
		kernelRuntimeTestHooks.setTranscribeForTest(
			vi.fn(async () => {
				throw new Error("Azure STT timed out after 20000ms");
			}),
		);

		const kernel = makeKernel();
		kernelRuntimeTestHooks.setKernelForTest(kernel);

		const db = await createVoiceTestDb();
		const client = createClient(createContext(db));

		const result = await client.enqueueMessage({
			conversationId: "home:voice-4",
			content: " ",
			idempotencyKey: "voice-fail-1",
			attachments: [audioAttachment()],
		});

		expect(kernel).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				content: expect.stringContaining("Azure STT timed out"),
			}),
		);
		expect(result.status).not.toBe("failed");
	});
});
