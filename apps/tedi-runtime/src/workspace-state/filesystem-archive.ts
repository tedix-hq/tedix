// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import { buildTar, extractTar, type TarInputEntry } from "./archive";
import type {
	StateArchiveCreateResult,
	StateArchiveExtractResult,
	StateBackend,
	StateTreeNode,
} from "./backend";

export async function createFileArchive(
	ops: Pick<StateBackend, "walkTree" | "readFileBytes" | "writeFileBytes">,
	path: string,
	sources: string[],
): Promise<StateArchiveCreateResult> {
	const entries: TarInputEntry[] = [];
	for (const source of sources) {
		const tree = await ops.walkTree(source);
		await appendArchiveNode(tree, entries, ops.readFileBytes.bind(ops));
	}

	const tar = buildTar(entries);
	await ops.writeFileBytes(path, tar);
	return {
		path,
		entries: entries.map((entry) => ({
			path: entry.path,
			type: entry.type,
			size: entry.type === "file" ? entry.bytes.byteLength : 0,
		})),
		bytesWritten: tar.byteLength,
	};
}

export async function extractFileArchive(
	ops: Pick<StateBackend, "readFileBytes" | "mkdir" | "writeFileBytes">,
	path: string,
	destination: string,
): Promise<StateArchiveExtractResult> {
	const entries = extractTar(await ops.readFileBytes(path));
	for (const entry of entries) {
		const destPath =
			destination === "/" ? `/${entry.path}` : `${destination}/${entry.path}`;
		if (entry.type === "directory") {
			await ops.mkdir(destPath, { recursive: true });
		} else if (entry.bytes) {
			await ops.writeFileBytes(destPath, entry.bytes);
		}
	}
	return {
		destination,
		entries: entries.map((entry) => ({
			path: entry.path,
			type: entry.type,
			size: entry.bytes?.byteLength ?? 0,
		})),
	};
}

async function appendArchiveNode(
	node: StateTreeNode,
	entries: TarInputEntry[],
	readFileBytes: (path: string) => Promise<Uint8Array>,
): Promise<void> {
	const relativePath = node.path.replace(/^\/+/, "");
	if (node.type === "directory") {
		entries.push({ path: relativePath || ".", type: "directory" });
		for (const child of node.children ?? []) {
			await appendArchiveNode(child, entries, readFileBytes);
		}
		return;
	}
	if (node.type === "file") {
		entries.push({
			path: relativePath,
			type: "file",
			bytes: await readFileBytes(node.path),
		});
	}
}
