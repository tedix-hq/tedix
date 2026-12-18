import { CHAT_ATTACHMENT_MAX_BYTES } from "@tedix/api-contract/schemas/chat-attachments";
import { expect, it, vi } from "vite-plus/test";
import { uploadChatAttachments } from "./chat-attachment-upload";

const textFile = {
	type: "file",
	fileName: "notes.txt",
	mimeType: "text/plain",
} as const;

it("rejects unsized text over the UTF-8 byte limit before uploading", async () => {
	const upload = vi.fn();
	const content = "é".repeat(CHAT_ATTACHMENT_MAX_BYTES / 2 + 1);

	await expect(
		uploadChatAttachments([{ ...textFile, content }], upload),
	).rejects.toThrow("Attachments must total at most 1 MiB per message.");
	expect(upload).not.toHaveBeenCalled();
});

it("counts decoded data URL bytes toward the same total as sized attachments", async () => {
	const upload = vi.fn();
	const attachments = [
		{ ...textFile, content: "data:text/plain;base64,YQ==" },
		{ ...textFile, content: "sized", size: CHAT_ATTACHMENT_MAX_BYTES - 1 },
	];

	await uploadChatAttachments(attachments, upload);
	expect(upload).toHaveBeenCalledTimes(2);
	upload.mockClear();

	await expect(
		uploadChatAttachments(
			[...attachments, { ...textFile, content: "a" }],
			upload,
		),
	).rejects.toThrow("Attachments must total at most 1 MiB per message.");
	expect(upload).not.toHaveBeenCalled();
});
