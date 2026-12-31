import { expect, mock, test } from "bun:test";
import {
	WORKSPACE_CHAT_FILE_LIMIT,
	workspaceFileKey,
} from "@tedix/api-contract/schemas/workspace-files";
import type { WorkspaceFileText } from "@tedix/api-contract/utils/workspace-file-text";
import {
	hydrateWorkspaceImages,
	resolveAttachments,
	type WorkspaceToolResultMessage,
	type WorkspaceUserMessage,
} from "./attachments";
import type { OutputDetail, WorkspaceDataPort } from "./data-port";
import { showMachineCall } from "./machine-rpc";

const scope = {
	organizationId: "org_test",
	workspaceId: "10000000-0000-4000-8000-000000000001",
};

test.each([
	{ limit: "count", count: 5, size: 1 },
	{ limit: "bytes", count: 1, size: 8 * 1024 * 1024 },
])(
	"newer Output images share the $limit limit with user images",
	async ({ limit, count, size }) => {
		const olderImage = {
			resourceId: "attached",
			mimeType: "image/png",
			size: 1,
		};
		const outputImages = Array.from({ length: count }, (_, index) => ({
			resourceId: `resource-${index}`,
			outputId: `output-${index}`,
			mimeType: "image/webp",
			size,
		}));
		const user: WorkspaceUserMessage = {
			role: "user",
			content: "An older attachment",
			timestamp: 1,
			imageAttachments: [olderImage],
		};
		const result: WorkspaceToolResultMessage = {
			role: "toolResult",
			toolCallId: "call",
			toolName: "run_code",
			isError: false,
			content: [{ type: "text", text: "viewImage result" }],
			timestamp: 2,
			imageAttachments: outputImages,
		};
		const files = new Map(
			[olderImage, ...outputImages].map(({ resourceId, size }) => [
				workspaceFileKey(scope.organizationId, scope.workspaceId, resourceId),
				size,
			]),
		);
		const get = mock(async (key: string) => {
			const size = files.get(key);
			return size === undefined
				? null
				: { size, arrayBuffer: async () => new ArrayBuffer(size) };
		});
		const bucket = { get } as unknown as R2Bucket;
		const messages = [user, result];
		if (limit === "count") {
			const [, textOnly] = await hydrateWorkspaceImages(
				messages,
				bucket,
				scope,
				false,
			);
			expect(textOnly?.content).toContainEqual({
				type: "text",
				text: expect.stringContaining("unavailable to this model"),
			});
			expect(get).not.toHaveBeenCalled();
		}

		const [attachment, viewed] = await hydrateWorkspaceImages(
			messages,
			bucket,
			scope,
			true,
		);
		expect(attachment?.content).toContainEqual({
			type: "text",
			text: expect.stringContaining("exceeded the image budget"),
		});
		expect(
			viewed?.role === "toolResult" &&
				viewed.content.filter((part) => part.type === "image"),
		).toHaveLength(count);
		expect(get).not.toHaveBeenCalledWith(
			workspaceFileKey(
				scope.organizationId,
				scope.workspaceId,
				olderImage.resourceId,
			),
		);
	},
);

test("a computer's picture reaches the model as a picture, never as text", async () => {
	const data = "/9j/2Q==";
	const call = {
		callId: "10000000-0000-4000-8000-000000000002",
		machine: "Studio",
		tool: "browser_tab" as const,
		status: "done" as const,
		result: `data:image/jpeg;base64,${data}`,
		createdAt: "2026-12-27T00:00:00.000Z",
	};
	const imageAttachments: WorkspaceToolResultMessage["imageAttachments"] = [];
	const shown = JSON.stringify([
		showMachineCall(call, ({ callId, data }) => {
			imageAttachments.push({
				resourceId: callId,
				mimeType: "image/jpeg",
				size: data.length,
				data,
			});
			return undefined;
		}),
		showMachineCall(call, () => "This model cannot view pictures."),
		showMachineCall(call),
	]);
	expect(shown).not.toContain(data);
	expect(shown).toContain("This model cannot view pictures.");

	const message: WorkspaceToolResultMessage = {
		role: "toolResult",
		toolCallId: "call",
		toolName: "run_code",
		isError: false,
		content: [{ type: "text", text: "screenshot result" }],
		timestamp: 1,
		imageAttachments,
	};
	const get = mock(async () => null);
	const [seen] = await hydrateWorkspaceImages(
		[message],
		{ get } as unknown as R2Bucket,
		scope,
		true,
	);
	expect(seen?.content).toContainEqual({
		type: "image",
		mimeType: "image/jpeg",
		data,
	});
	expect(get).not.toHaveBeenCalled();
});

function document(
	id: string,
	content: Partial<Extract<OutputDetail["content"], { kind: "document" }>>,
): OutputDetail {
	return {
		id,
		title: id,
		kind: "document",
		status: "active",
		revision: 1,
		revisionId: `rev-${id}`,
		updatedAt: "",
		content: { kind: "document", blocks: [], ...content },
	};
}

function contextEntries(context: string) {
	return context
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line));
}

test("inline budget counts UTF-8 bytes across Outputs and deduplicates references", async () => {
	const text = "😀".repeat(1000);
	const getOutput = mock(async (id: string) =>
		document(id, { blocks: [{ type: "paragraph", text }] }),
	);
	const { context } = await resolveAttachments(
		{ getOutput } as WorkspaceDataPort,
		[{ outputId: "first" }, { outputId: "first" }, { outputId: "second" }],
	);
	const entries = contextEntries(context);
	expect(getOutput.mock.calls).toEqual([["first"], ["second"]]);
	expect(entries.map((entry) => entry.outputId)).toEqual(["first", "second"]);
	expect(entries[0].content.blocks[0].text).toBe(text);
	expect(entries[1]).toMatchObject({ revisionId: "rev-second" });
	expect(entries[1]).not.toHaveProperty("content");
});

test("a chat-only upload supplies private text through its scoped file reference", async () => {
	const resourceId = "10000000-0000-4000-8000-000000000002";
	const file = { workspaceId: scope.workspaceId, resourceId, chatOnly: true };
	const readFileText = mock(async () => ({
		status: "text" as const,
		text: "note",
	}));
	const { attachments, context } = await resolveAttachments(
		{ readFileText } as WorkspaceDataPort,
		[{ outputId: resourceId, chatOnly: true }],
		undefined,
		async () => ({
			...scope,
			resourceId,
			uploadId: "fixture",
			filename: "note.txt",
			mimeType: "text/plain",
			size: 4,
			createdByKind: "user",
			createdById: "u1",
			createdAt: "2026-01-01T00:00:00Z",
			expiresAt: "2026-01-02T00:00:00Z",
			chatOnly: true,
			chatReady: true,
			mimeValidated: true,
		}),
	);
	expect(readFileText).toHaveBeenCalledWith(file);
	expect(attachments).toMatchObject([{ outputId: resourceId, chatOnly: true }]);
	expect(contextEntries(context)[0].fileText).toBe("note");
});

test("every attachment is named even after the inline text budget runs out", async () => {
	const ids = Array.from(
		{ length: WORKSPACE_CHAT_FILE_LIMIT },
		(_, index) => `receipt-${index + 1}`,
	);
	const data = {
		getOutput: async (id: string) => fileOutput(id),
		readFileText: async () => ({
			status: "text" as const,
			text: "A line from a receipt\n".repeat(2_000),
		}),
	} as WorkspaceDataPort;
	const request = ids.map((outputId) => ({ outputId }));
	const { attachments, context } = await resolveAttachments(data, request);
	expect(attachments.map(({ title }) => title)).toEqual(ids);
	const entries = contextEntries(context);
	expect(entries.map(({ title }) => title)).toEqual(ids);
	expect(entries.at(-1)).not.toHaveProperty("fileText");
	expect(entries.at(-1)?.fileTextNote).toContain(
		'env.outputs.readFileText({ outputId: "receipt-100"',
	);
	await expect(
		resolveAttachments(data, [...request, { outputId: "receipt-101" }]),
	).rejects.toThrow();
});

function fileOutput(
	id: string,
	extract?: { type: "paragraph"; text: string }[],
) {
	return document(id, {
		file: { workspaceId: scope.workspaceId, resourceId: id, extract },
	});
}

async function attachFiles(
	outputs: OutputDetail[],
	texts: Record<string, WorkspaceFileText>,
) {
	const data = {
		getOutput: async (id: string) =>
			outputs.find((output) => output.id === id) ?? null,
		readFileText: async ({ resourceId }: { resourceId: string }) =>
			texts[resourceId] ?? null,
	} as WorkspaceDataPort;
	const { context } = await resolveAttachments(
		data,
		outputs.map(({ id }) => ({ outputId: id })),
	);
	return contextEntries(context);
}

test("uploaded files share a text budget and previews resume on a whole line", async () => {
	const budget = "budget note\n".repeat(170);
	const rows = Array.from({ length: 40 }, (_, index) =>
		`Ledger entry ${index + 1}`.padEnd(999, "."),
	);
	const [short, preview, deferred] = await attachFiles(
		["budget", "ledger", "notes"].map((id) => fileOutput(id)),
		{
			budget: { status: "text", text: budget },
			ledger: { status: "text", text: rows.join("\n") },
			notes: { status: "text", text: "notes\n".repeat(900) },
		},
	);
	expect(short.fileText).toBe(budget);
	expect(preview.fileText).toBe(rows.slice(0, 30).join("\n"));
	expect(preview.fileTextNote).toMatch(
		/env\.outputs\.readFileText.*startLine 31/,
	);
	expect(deferred).not.toHaveProperty("fileText");
	expect(deferred.fileTextNote).toContain("900 lines");
});

test("chat names unreadable scan pages and earlier uploads keep their stored preview", async () => {
	const [scan, olderScan, earlier] = await attachFiles(
		[
			fileOutput("scan.pdf"),
			fileOutput("older-scan.pdf"),
			fileOutput("earlier", [
				{ type: "paragraph", text: "Opening paragraph." },
			]),
		],
		{
			"scan.pdf": { status: "no_text", text: "", pdfPageCount: 3 },
			"older-scan.pdf": { status: "no_text", text: "" },
		},
	);
	expect(scan).not.toHaveProperty("fileText");
	expect(scan.fileTextNote).toContain(
		"Pages 1–3 of this PDF have no readable text",
	);
	expect(olderScan.fileTextNote).toContain("Page numbers are unavailable");
	expect(earlier).toMatchObject({
		fileText: "Opening paragraph.",
		fileTextNote: expect.stringContaining("only the start of the file"),
	});
});

test("a reply on the person's own computer gets whole files, and names what it misses", async () => {
	const long = "A line of text\n".repeat(20_000);
	const data = {
		getOutput: async (id: string) =>
			id === "doc"
				? document(id, {
						blocks: [{ type: "paragraph", text: "x".repeat(20_000) }],
					})
				: fileOutput(id),
		readFileText: async ({ resourceId }: { resourceId: string }) =>
			resourceId === "long"
				? { status: "text" as const, text: long }
				: resourceId === "note"
					? { status: "text" as const, text: "Call Mia." }
					: resourceId === "scan"
						? { status: "no_text" as const, text: "" }
						: null,
	} as WorkspaceDataPort;
	const request = ["photo", "doc", "scan", "clip", "long", "note"].map(
		(outputId) => ({
			outputId,
		}),
	);
	const resolve = (plan?: "claude-code" | "codex") =>
		resolveAttachments(
			data,
			request,
			async ({ resourceId }) =>
				resourceId === "photo" || resourceId === "scan"
					? {
							resourceId,
							mimeType: resourceId === "scan" ? "application/pdf" : "image/png",
							size: 10,
						}
					: null,
			undefined,
			plan,
		);
	const missed = [undefined, undefined, "scan", "all", "rest", undefined];
	const claude = await resolve("claude-code");
	expect(claude.attachments.map((file) => file.ownPlanMisses)).toEqual(
		missed as never,
	);
	expect(claude.images.map(({ resourceId }) => resourceId)).toEqual([
		"photo",
		"scan",
	]);
	const entries = contextEntries(claude.context);
	expect(entries[1].contentText).toContain("x".repeat(20_000));
	expect(entries[4].fileText.length).toBeGreaterThan(60_000);
	expect(entries[4].fileTextNote).toContain("only the start");
	expect(entries[5].fileText).toBe("Call Mia.");
	expect(claude.context).not.toContain("env.outputs");
	// Codex takes no PDF, and a Tedix model sees the same warnings beforehand.
	for (const plan of ["codex", undefined] as const) {
		const other = await resolve(plan);
		expect(other.images.map(({ resourceId }) => resourceId)).toEqual(["photo"]);
		expect(other.attachments.map((file) => file.ownPlanMisses)).toEqual(
			missed as never,
		);
	}
});
