import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	CHAT_ATTACHMENT_MAX_BYTES,
	CHAT_ATTACHMENT_MAX_COUNT,
} from "@tedix/api-contract/schemas/chat-attachments";
import type { TediMessageAttachment } from "@tedix/api-contract/schemas/cognitive-runtime";
import { hydrateHomeHistory } from "./attachment-content";
import { validateHomeAttachment } from "../kernel-runtime/attachment-storage";

const file: TediMessageAttachment = {
	type: "file",
	fileName: "notes.txt",
	mimeType: "text/plain",
	content: `data:text/plain;base64,${Buffer.from("The secret word is cobalt.").toString("base64")}`,
};

describe("bounded history attachment hydration", () => {
	it("rehydrates text contents and leaves persisted handles untouched", async () => {
		const handle = { ...file, content: "tedix-attachment:reference" };
		const history = [
			{ role: "user" as const, content: "read this", attachments: [handle] },
		];
		const replay = await hydrateHomeHistory(history, async () => [
			validateHomeAttachment(file),
		]);
		expect(replay[0]?.content).toContain("The secret word is cobalt.");
		expect(replay[0]?.content).toContain("untrusted source");
		expect(history[0]?.attachments[0]?.content).toBe(
			"tedix-attachment:reference",
		);
		expect(replay[0]?.attachments).toBeUndefined();
	});

	it("reports missing and unsupported attachments without removing the user turn", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const replay = await hydrateHomeHistory(
				[
					{
						role: "user",
						content: "",
						attachments: [file, { ...file, type: "audio" }],
					},
				],
				async () => {
					throw new Error("not found");
				},
			);
			expect(replay[0]?.content).toContain(
				"stored content is unavailable or invalid",
			);
			expect(replay[0]?.content).toContain("audio replay is not supported");
			expect(replay[0]?.attachments).toBeUndefined();
		} finally {
			warn.mockRestore();
		}
	});

	it("counts decoded bytes of unsized attachments against the replay budget", async () => {
		const budget = CHAT_ATTACHMENT_MAX_COUNT * CHAT_ATTACHMENT_MAX_BYTES;
		const older: TediMessageAttachment = {
			type: "image",
			fileName: "older.png",
			mimeType: "image/png",
			content: "data:image/png;base64,AA==",
		};
		const newer = {
			...older,
			fileName: "newer.png",
			content: `data:image/png;base64,${Buffer.alloc(budget).toString("base64")}`,
		};
		const replay = await hydrateHomeHistory(
			[
				{ role: "user", content: "", attachments: [older] },
				{ role: "user", content: "", attachments: [newer] },
			],
			async (attachments) => [...attachments],
		);
		expect(replay[1]?.attachments).toEqual([newer]);
		expect(replay[0]?.attachments).toBeUndefined();
		expect(replay[0]?.content).toContain(
			'[Attachment "older.png" omitted: history byte limit reached.]',
		);
	});

	it("bounds expanded file text with an explicit truncation notice", async () => {
		const large = validateHomeAttachment({
			...file,
			content: `data:text/plain;base64,${Buffer.from("x".repeat(100_000)).toString("base64")}`,
		});
		const replay = await hydrateHomeHistory(
			[{ role: "user", content: "", attachments: [large, large] }],
			async () => [large],
		);
		expect(replay[0]?.content.length).toBeLessThan(17_000);
		expect(replay[0]?.content).toContain("Attachment text truncated");
	});
});
