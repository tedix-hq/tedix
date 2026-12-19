import { DatabaseSync } from "node:sqlite";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { kernelConversations } from "@tedix/db/schema/kernel-conversations";
import { kernelRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import {
	fallbackConversationTitle,
	KERNEL_AUTO_TITLE_SOURCE,
	sanitizeConversationTitle,
} from "./conversation-title-text";
import { generateAndPersistHomeConversationTitle } from "./conversation-title";
import { insertKernelRuntimeEvent } from "./kernel-event-writes";

const { generateText, configuredModel } = vi.hoisted(() => ({
	generateText:
		vi.fn<typeof import("../../../lib/traced-ai").tracedAi.generateText>(),
	configuredModel: vi.fn<typeof import("./llm").configuredKernelRouteModel>(),
}));
vi.mock("../../../lib/traced-ai", () => ({ tracedAi: { generateText } }));
vi.mock("./llm", () => ({ configuredKernelRouteModel: configuredModel }));

it.each([
	[
		"[[tedix-context:workspace:abc:Supplier%20review]]\nA304. Please draft the reply to that thread today.",
		"Draft the reply to that thread",
	],
	[
		"Bitte fasse die neuen Reddit-Threads von heute zusammen",
		"Fasse die neuen Reddit-Threads von heute",
	],
	["[[tedix-context:output:abc:Report]]", null],
	["3f2a9c1e-6b7d", null],
])("derives a provisional title from %s", (request, expected) => {
	expect(fallbackConversationTitle(request)).toBe(expected);
});

it.each([
	["I’m sorry, but I can’t help with that", null],
	["Drafting a Sorry Note", "Drafting a Sorry Note"],
	["[[tedix-context:workspace:abc:Supplier%20review", null],
])("sanitizes model output %s", (output, expected) => {
	expect(sanitizeConversationTitle(output)).toBe(expected);
});

const turn = {
	organizationId: "org-1",
	conversationId: "home:cli:/private/customer-workspace",
	runId: "run-1",
	userContent: "Review our private acquisition terms",
	assistantContent: "Here is the review.",
};
const { organizationId, conversationId, runId, userContent, assistantContent } =
	turn;
const otherOrg = "org-2";
const modelRef = "azure-openai/sample-route";

function modelOutput(text: string) {
	generateText.mockResolvedValue({ text } as Awaited<
		ReturnType<typeof generateText>
	>);
}

describe("auto-titling a settled conversation", () => {
	let sqlite: DatabaseSync;
	let db: DbClient;
	let context: BaseContext;
	let logs: ReturnType<typeof vi.spyOn<typeof console, "log">>;
	let warnings: ReturnType<typeof vi.spyOn<typeof console, "warn">>;

	beforeEach(() => {
		sqlite = new DatabaseSync(":memory:");
		sqlite.exec(`
CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE tedis (id TEXT PRIMARY KEY NOT NULL);
${schemaDdl(kernelRuntimeEvents)}
${schemaDdl(kernelConversations)}
INSERT INTO organizations (id) VALUES ('${organizationId}'), ('${otherOrg}');
`);
		db = createDbClient(createD1Facade(sqlite));
		context = { db, env: {} } as BaseContext;
		configuredModel.mockReset().mockResolvedValue({
			modelRef,
		} as NonNullable<Awaited<ReturnType<typeof configuredModel>>>);
		generateText.mockReset();
		logs = vi.spyOn(console, "log").mockImplementation(() => {});
		warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		sqlite.close();
	});

	function logText() {
		return JSON.stringify([...logs.mock.calls, ...warnings.mock.calls]);
	}

	it("persists a private title for the correct tenant and bills the settled run", async () => {
		const title = "Confidential supplier contract review";
		const reference = "Long%20label".repeat(100);
		modelOutput(`"${title}."`);
		await db.insert(kernelRuntimeEvents).values({
			id: "other-tenant-rename",
			organizationId: otherOrg,
			conversationId,
			kind: "conversation.updated",
			payload: { title: "Another tenant's title" },
		});

		await generateAndPersistHomeConversationTitle(context, {
			...turn,
			userContent: `[[tedix-context:workspace:id:${reference}]]\n\n${userContent}`,
		});

		expect(configuredModel).toHaveBeenCalledWith(
			context.env,
			expect.objectContaining({
				organizationId,
				runId,
				sessionKey: conversationId,
			}),
		);
		expect(generateText).toHaveBeenCalledWith(
			expect.objectContaining({
				messages: [
					{
						role: "user",
						content: `User: ${userContent}\n\nAssistant: ${assistantContent}`,
					},
				],
			}),
		);
		const events = await db.select().from(kernelRuntimeEvents);
		expect(
			events.filter(({ id }) => id !== "other-tenant-rename"),
		).toMatchObject([
			{
				organizationId,
				conversationId,
				kind: "conversation.updated",
				runId: null,
				payload: { conversation: { title }, source: KERNEL_AUTO_TITLE_SOURCE },
			},
		]);
		expect(logs).toHaveBeenCalledWith(
			expect.objectContaining({ event: "auto_title_set" }),
		);
		for (const privateText of [
			title,
			userContent,
			assistantContent,
			conversationId,
		]) {
			expect(logText()).not.toContain(privateText);
		}
	});

	it.each([
		{
			reason: "an already titled conversation",
			chat: conversationId,
			events: [
				{ kind: "conversation.updated", payload: { title: "Operator title" } },
			],
		},
		{
			reason: "a later exchange",
			chat: conversationId,
			events: [{ kind: "message.completed" }, { kind: "message.completed" }],
		},
		{ reason: "the main conversation", chat: "home:main", events: [] },
		{
			reason: "a smoke conversation",
			chat: "home:mcp-tasks-live-smoke-123",
			events: [],
		},
	] as const)("skips generation for $reason", async ({ chat, events }) => {
		if (events.length) {
			await db.insert(kernelRuntimeEvents).values(
				events.map((event, index) => ({
					...event,
					id: `event-${index}`,
					organizationId,
					conversationId: chat,
				})),
			);
		}

		await generateAndPersistHomeConversationTitle(context, {
			...turn,
			conversationId: chat,
		});

		expect(configuredModel).not.toHaveBeenCalled();
	});

	it.each(["provider error", "placeholder output"])(
		"keeps the first-message title provisional after %s",
		async (failure) => {
			const providerText = "private provider response";
			const causeText = "private prompt body";
			if (failure === "provider error") {
				generateText.mockRejectedValue(
					new Error(providerText, { cause: new TypeError(causeText) }),
				);
			} else {
				modelOutput('"Chat"');
			}
			await insertKernelRuntimeEvent(context, {
				id: "first-message",
				organizationId,
				conversationId,
				kind: "message.received",
				payload: { channel: "home", role: "user", content: userContent },
			});
			await db.insert(kernelRuntimeEvents).values({
				id: "first-reply",
				organizationId,
				conversationId,
				kind: "message.completed",
			});

			await generateAndPersistHomeConversationTitle(context, turn);

			expect(generateText).toHaveBeenCalledOnce();
			expect(await db.select().from(kernelConversations)).toMatchObject([
				{ title: userContent, titleSource: "provisional" },
			]);
			const events = await db.select().from(kernelRuntimeEvents);
			expect(events.some(({ kind }) => kind === "conversation.updated")).toBe(
				false,
			);
			if (failure === "provider error") {
				expect(warnings).toHaveBeenCalledWith(
					expect.objectContaining({ event: "auto_title_model_failed" }),
				);
				for (const privateText of [providerText, causeText, userContent]) {
					expect(logText()).not.toContain(privateText);
				}
			}
		},
	);

	it("fails softly when the guard read fails without logging private error text", async () => {
		const errorText = "customer token in database failure";
		const causeText = "private SQL parameter";
		vi.spyOn(db, "select").mockImplementation(() => {
			throw new Error(errorText, { cause: new TypeError(causeText) });
		});

		await generateAndPersistHomeConversationTitle(context, turn);

		expect(warnings).toHaveBeenCalledWith(
			expect.objectContaining({ event: "auto_title_failed" }),
		);
		for (const privateText of [errorText, causeText, conversationId]) {
			expect(logText()).not.toContain(privateText);
		}
	});
});
