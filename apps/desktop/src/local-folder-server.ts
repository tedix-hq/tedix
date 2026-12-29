import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { basename } from "node:path";
import type { LocalFolderRequest } from "@tedix/api-contract/schemas/local-folder";
import { folderFiles } from "./local-folder-files";

const BODY_BYTES = 4 * 1024 * 1024;

/**
 * Serves the chosen folders to the workspace on this Mac, on the loopback
 * address and with a key that only that workspace gets.
 */
export async function serveFolders(options: {
	changesDir: string;
	/** The folder of a workspace, or undefined when it has none. */
	folderOf: (workspaceId: string) => string | undefined;
	/** Opens a file in its app, or shows it in Finder. */
	reveal: (path: string, how: "open" | "show") => Promise<void>;
}) {
	const files = folderFiles(options.changesDir);
	const key = randomBytes(32).toString("hex");
	const expected = Buffer.from(`Bearer ${key}`);

	async function answer(request: LocalFolderRequest): Promise<unknown> {
		const folder = options.folderOf(request.workspaceId);
		if (request.op === "info") return folder ? basename(folder) : null;
		if (!folder) throw new Error("This workspace has no folder on this Mac.");
		switch (request.op) {
			case "open":
			case "show":
				await options.reveal(
					await files.find(folder, request.path),
					request.op,
				);
				return null;
			case "undo":
				return files.undo(folder, request.changeId);
			case "list":
				return files.list(folder, request.input);
			case "search":
				return files.search(folder, request.input);
			case "read":
				return files.read(folder, request.chat, request.input);
			case "preview":
				return files.preview(folder, request.chat, request.input);
			case "write":
			case "edit":
				return files.change(folder, request.chat, request.input);
		}
	}

	const server = createServer((request, response) => {
		const sent = Buffer.from(request.headers.authorization ?? "");
		if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) {
			response.writeHead(403).end();
			return;
		}
		void (async () => {
			const chunks: Buffer[] = [];
			let size = 0;
			for await (const chunk of request) {
				size += (chunk as Buffer).length;
				if (size > BODY_BYTES) throw new Error("This text is too large.");
				chunks.push(chunk as Buffer);
			}
			return answer(JSON.parse(Buffer.concat(chunks).toString("utf8")));
		})()
			.then(
				(value) => ({ value }),
				(error: unknown) => ({
					error: error instanceof Error ? error.message : String(error),
				}),
			)
			.then((body) => {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify(body));
			});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	server.unref();
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
		key,
	};
}
