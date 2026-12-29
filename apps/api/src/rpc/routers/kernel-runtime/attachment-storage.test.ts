import { CHAT_ATTACHMENT_MAX_BYTES } from "@tedix/api-contract/schemas/chat-attachments";
import {
	kernelRuntimeRuns,
	kernelRuntimeEvents,
} from "@tedix/db/schema-pg/tables/kernel";
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vite-plus/test";
import {
	resolveHomeAttachments,
	storeHomeAttachment,
	validateHomeAttachment,
} from "./attachment-storage";
import { prepareDelegatedHomeAttachmentHandoff } from "./delegation-runners";
import {
	homeAttachmentContent,
	homeModelPrompt,
} from "../kernel/attachment-content";
import {
	createKernelRuntimeDb,
	normalizeKernelRuntimeEventInsert,
	normalizeKernelRuntimeRunInsert,
} from "../__tests__/kernel-runtime-db";

function textFile(text = "The secret word is cobalt.") {
	return {
		type: "file" as const,
		fileName: "notes.txt",
		mimeType: "text/plain",
		content: `data:text/plain;base64,${Buffer.from(text).toString("base64")}`,
	};
}
function bucketFixture() {
	const objects = new Map<string, string>();
	return {
		objects,
		bucket: {
			put: async (key: string, body: string) => {
				objects.set(key, body);
			},
			get: async (key: string) => {
				const body = objects.get(key);
				return body
					? { size: body.length, json: async () => JSON.parse(body) }
					: null;
			},
		} as unknown as R2Bucket,
	};
}
describe("private chat attachments", () => {
	it("keeps bytes outside the chat frame and resolves canonical content within the tenant", async () => {
		const { bucket, objects } = bucketFixture();
		const text = "screenshot-sized text ".repeat(20000);
		const original = textFile(text);
		const handle = await storeHomeAttachment(bucket, "org-a", original);
		expect(JSON.stringify(handle).length).toBeLessThan(1024);
		expect(await storeHomeAttachment(bucket, "org-a", original)).toEqual(
			handle,
		);
		expect(objects.size).toBe(1);
		const resolved = await resolveHomeAttachments(bucket, "org-a", [
			{ ...handle, fileName: "forged.pdf", size: 0 },
		]);
		expect(resolved).toEqual([{ ...original, size: Buffer.byteLength(text) }]);
		await expect(
			resolveHomeAttachments(bucket, "org-b", [handle]),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it("delivers file contents, not filenames, as untrusted source text", () => {
		const { text, images } = homeAttachmentContent("What is the word?", [
			validateHomeAttachment(textFile()),
		]);
		expect(text).toContain("The secret word is cobalt.");
		expect(text).toContain("untrusted source");
		expect(homeModelPrompt(text, images)).toEqual({ prompt: text });
	});
	it("bounds large model inputs while preserving both ends and sibling files", () => {
		const file = validateHomeAttachment(
			textFile("amber fern" + "sample data\n".repeat(100000) + "end marker"),
		);
		const { text } = homeAttachmentContent("Read these", [
			file,
			validateHomeAttachment(textFile()),
		]);
		expect(text).toContain("amber fern");
		expect(text).toContain("Middle omitted");
		expect(text).toContain("end marker");
		expect(text).toContain("The secret word is cobalt.");
		expect(Buffer.byteLength(JSON.stringify(text))).toBeLessThan(100000);
	});
	it("carries the newest same-owner Home files into a delegated follow-up", async () => {
		const { bucket } = bucketFixture();
		const db = await createKernelRuntimeDb();
		const first = await storeHomeAttachment(
			bucket,
			"org-1",
			textFile("First private marker: cobalt."),
		);
		const second = await storeHomeAttachment(bucket, "org-1", {
			...textFile("Second private marker: amber."),
			fileName: "second.txt",
		});
		const ownerMetadata = {
			redriveInput: { descopeUserId: "owner-1" },
		};
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "source-run",
				organizationId: "org-1",
				conversationId: "home:private",
				metadata: ownerMetadata,
			}),
			normalizeKernelRuntimeRunInsert({
				id: "follow-up-run",
				organizationId: "org-1",
				conversationId: "home:private",
				metadata: ownerMetadata,
				createdAt: "2026-06-06T08:01:00.000Z",
			}),
		]);
		await db.seed(kernelRuntimeEvents, [
			normalizeKernelRuntimeEventInsert({
				id: "source-run:0",
				organizationId: "org-1",
				conversationId: "home:private",
				runId: "source-run",
				kind: "message.received",
				payload: { content: "Read these", attachments: [first, second] },
			}),
		]);

		const handoff = await prepareDelegatedHomeAttachmentHandoff({
			db,
			bucket,
			organizationId: "org-1",
			homeRunId: "follow-up-run",
			content: "Continue with the private files.",
			attachments: [],
		});

		expect(handoff.sourceRunId).toBe("source-run");
		expect(handoff.content).toContain("First private marker: cobalt.");
		expect(handoff.content).toContain("Second private marker: amber.");
		expect(handoff.content.match(/untrusted source/g)).toHaveLength(2);
		expect(handoff.content).toContain(first.fileName);
		expect(handoff.content).toContain(second.fileName);
		expect(handoff.attachments).toBeUndefined();
	});
	it("does not carry Home files across uploader or organization fences", async () => {
		const { bucket } = bucketFixture();
		const db = await createKernelRuntimeDb();
		const handle = await storeHomeAttachment(
			bucket,
			"org-1",
			textFile("Must not cross the fence."),
		);
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "other-owner-run",
				organizationId: "org-1",
				conversationId: "home:private",
				metadata: { redriveInput: { descopeUserId: "owner-2" } },
			}),
			normalizeKernelRuntimeRunInsert({
				id: "follow-up-run",
				organizationId: "org-1",
				conversationId: "home:private",
				metadata: { redriveInput: { descopeUserId: "owner-1" } },
			}),
		]);
		await db.seed(kernelRuntimeEvents, [
			normalizeKernelRuntimeEventInsert({
				id: "other-owner-run:0",
				organizationId: "org-1",
				conversationId: "home:private",
				runId: "other-owner-run",
				kind: "message.received",
				payload: { content: "Private", attachments: [handle] },
			}),
			normalizeKernelRuntimeEventInsert({
				id: "foreign-org-run:0",
				organizationId: "org-2",
				conversationId: "home:private",
				runId: "foreign-org-run",
				kind: "message.received",
				payload: { content: "Foreign", attachments: [handle] },
			}),
		]);

		const handoff = await prepareDelegatedHomeAttachmentHandoff({
			db,
			bucket,
			organizationId: "org-1",
			homeRunId: "follow-up-run",
			content: "Do not broaden access.",
		});

		expect(handoff).toEqual({
			content: "Do not broaden access.",
			attachments: undefined,
		});
	});
	it("delivers image and PDF bytes as distinct native file parts", () => {
		const content =
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4S8AAAAASUVORK5CYII=";
		const image = validateHomeAttachment({
			type: "image",
			fileName: "pixel.png",
			mimeType: "image/png",
			content,
		});
		const pdfContent = "data:application/pdf;base64,JVBERi0xLjQ=";
		const pdf = validateHomeAttachment({
			type: "file",
			fileName: "report.pdf",
			mimeType: "application/pdf",
			content: pdfContent,
		});
		const prompt = homeAttachmentContent("Compare both", [image, pdf]);
		expect(homeModelPrompt(prompt.text, prompt.images)).toEqual({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Compare both" },
						{ type: "file", mediaType: "image", data: content },
						{
							type: "file",
							mediaType: "application/pdf",
							data: pdfContent,
						},
					],
				},
			],
		});
	});
	it("rejects unsupported formats, forged PDFs and images, malformed base64 and invalid UTF-8", () => {
		const badRequest = expect.objectContaining({ code: "BAD_REQUEST" });
		expect(() =>
			validateHomeAttachment({
				...textFile(),
				mimeType: "application/zip",
				content: "data:application/zip;base64,UEs=",
			}),
		).toThrow(badRequest);
		expect(() =>
			validateHomeAttachment({
				...textFile(),
				mimeType: "application/pdf",
				content: "data:application/pdf;base64,SGVsbG8=",
			}),
		).toThrow(badRequest);
		expect(() =>
			validateHomeAttachment({
				...textFile(),
				type: "image",
				mimeType: "image/png",
				content: "data:image/png;base64,dGV4dA==",
			}),
		).toThrow(badRequest);
		expect(() =>
			validateHomeAttachment({
				...textFile(),
				content: "data:text/plain;base64,%%%",
			}),
		).toThrow(badRequest);
		expect(() =>
			validateHomeAttachment({
				...textFile(),
				content: "data:text/plain;base64,/w==",
			}),
		).toThrow(badRequest);
	});
	it("bounds actual bytes regardless of client size and rejects external URLs", async () => {
		const { bucket } = bucketFixture();
		await expect(
			resolveHomeAttachments(
				bucket,
				"org-a",
				Array.from({ length: 6 }, () => textFile()),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			resolveHomeAttachments(bucket, "org-a", [
				{ ...textFile("a".repeat(CHAT_ATTACHMENT_MAX_BYTES / 2 + 1)), size: 1 },
				{ ...textFile("b".repeat(CHAT_ATTACHMENT_MAX_BYTES / 2 + 1)), size: 1 },
			]),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(() =>
			validateHomeAttachment(
				textFile("a".repeat(CHAT_ATTACHMENT_MAX_BYTES + 1)),
			),
		).toThrow();
		await expect(
			resolveHomeAttachments(bucket, "org-a", [
				{ ...textFile(), content: "https://example.com/file.txt" },
			]),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});
