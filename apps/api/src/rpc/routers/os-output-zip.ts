import { implement, ORPCError } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	OS_OUTPUT_ZIP_CHAT_LIMIT,
	OS_OUTPUT_ZIP_FILE_LIMIT,
	OS_OUTPUT_ZIP_INVENTORY_NAME,
	OS_OUTPUT_ZIP_MIB_LIMIT,
	type OutputZipSelection,
	OutputZipSelectionSchema,
} from "@tedix/api-contract/schemas/os-output-bulk";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import { strToU8, zipSync } from "fflate";
import { listWorkspaceOutputSummaries } from "../../services/workspace-output-storage-reads";
import { assertOsAuthorAuthorization, AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { base, type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	canReadDerivedRevision,
	readVisibleOutputRevision,
} from "./os-output-access";
import { renderOfficeExport } from "./os-output-export";
import {
	workspaceChatMarkdown,
	workspaceTasksCsv,
} from "./os-workspace-zip-content";
import { requirePublishedFile } from "./os-workspace-files";
import { requireOutput, requireWorkspace } from "./workspace-guards";
import { queryDb } from "./workspace-request-context";

const byteLimit = OS_OUTPUT_ZIP_MIB_LIMIT * 1024 * 1024;
const notesFilename = "Files not included.txt";
const inventoryFilename = OS_OUTPUT_ZIP_INVENTORY_NAME;
const officeFormat = {
	document: "docx",
	sheet: "xlsx",
	presentation: "pptx",
} as const;

export const outputsDownloadZip = implement(osWorkspacesContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(AUTHZ.osRead)
	.outputs.downloadZip.handler(async ({ context, input }) => {
		if (input.workspaceId) await requireWorkspace(context, input.workspaceId);
		const url = new URL("/os-output-zip", context.env.API_URL);
		if (input.workspaceId)
			url.searchParams.set("workspaceId", input.workspaceId);
		if (input.folderPath) url.searchParams.set("folderPath", input.folderPath);
		if (input.outputIds)
			url.searchParams.set(
				"outputIds",
				[...new Set(input.outputIds)].join(","),
			);
		return { download: url.toString() };
	});

function safeName(name: string) {
	const clean = name
		.toWellFormed()
		.normalize("NFC")
		.replace(/[\p{Cc}\\/:*?"<>|]/gu, "_")
		.trim()
		.replace(/[. ]+$/, "");
	if (!clean) return "_";
	return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[ .]|$)/i.test(clean)
		? `_${clean}`
		: clean;
}

function folderMatches(parent: string, path: string | null) {
	return path === parent || path?.startsWith(`${parent}/`);
}

async function folderFileIds(
	context: BaseContext,
	workspaceId: string,
	path: string,
) {
	const workspace = await requireWorkspace(context, workspaceId);
	const files = await listWorkspaceOutputSummaries(
		queryDb(context),
		{
			organizationId: workspace.organizationId,
			workspaceId,
		},
		{ status: "active", includeSources: true },
	);
	const matches = files.filter((file) => folderMatches(path, file.folderPath));
	if (matches.length <= OS_OUTPUT_ZIP_FILE_LIMIT)
		return matches.map((file) => file.id);

	// Count only readable files, and refuse an oversized folder before rendering.
	const ids: string[] = [];
	for (const { id, accessEnvelope } of matches) {
		if (
			!(await canReadDerivedRevision(context, {
				organizationId: workspace.organizationId,
				accessEnvelope,
			}))
		)
			continue;
		ids.push(id);
		if (ids.length > OS_OUTPUT_ZIP_FILE_LIMIT)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`This folder contains more than ${OS_OUTPUT_ZIP_FILE_LIMIT} readable files. Download a subfolder or select fewer files.`,
			);
	}
	return ids;
}

async function zipEntry(
	context: BaseContext,
	output: OsOutputRow,
	revision: Awaited<ReturnType<typeof readVisibleOutputRevision>>,
	remaining: number,
) {
	const { content } = revision;
	let object: R2ObjectBody | null;
	let name: string;
	if (content.kind === "document" && content.file) {
		const { workspaceId, resourceId } = content.file;
		const orgId = output.organizationId;
		await requireWorkspace(context, workspaceId);
		const file = await requirePublishedFile(
			context,
			orgId,
			workspaceId,
			resourceId,
		);
		if (file.size > remaining) return null;
		// A renamed file keeps its new name, and its type if the name dropped it.
		const type = /\.[^./\\]+$/.exec(file.filename)?.[0] ?? "";
		name = output.title.toLowerCase().endsWith(type.toLowerCase())
			? output.title
			: `${output.title}${type}`;
		object = await context.env.SKILL_ARTIFACTS.get(
			workspaceFileKey(orgId, workspaceId, resourceId),
		);
		if (!object || object.size !== file.size)
			throw new Error("Upload unavailable");
	} else if (content.kind === "video") {
		name = `${output.title}.mp4`;
		object = await context.env.TEDI_R2_BUCKET.get(
			`video-renders/${output.organizationId}/${content.renderId}/output.mp4`,
		);
		if (!object) throw new Error("Video unavailable");
	} else {
		// Use the same author permission as individual Office exports.
		assertOsAuthorAuthorization(context);
		const format = officeFormat[content.kind];
		const bytes = await renderOfficeExport(context, output, revision, format);
		return bytes.byteLength <= remaining
			? { name: `${output.title}.${format}`, bytes }
			: null;
	}
	if (object.size > remaining) {
		await object.body.cancel();
		return null;
	}
	return { name, bytes: new Uint8Array(await object.arrayBuffer()) };
}

async function workspaceFiles(context: BaseContext, workspaceId: string) {
	const workspace = await requireWorkspace(context, workspaceId);
	const files = await listWorkspaceOutputSummaries(
		queryDb(context),
		{
			organizationId: workspace.organizationId,
			workspaceId,
		},
		{ status: "active", includeSources: true },
	);
	const ids: string[] = [];
	const skipped: string[] = [];
	for (const { id, title, folderPath, accessEnvelope } of files) {
		if (
			!(await canReadDerivedRevision(context, {
				organizationId: workspace.organizationId,
				accessEnvelope,
			}))
		)
			continue;
		if (ids.length < OS_OUTPUT_ZIP_FILE_LIMIT) ids.push(id);
		else
			skipped.push(
				JSON.stringify(folderPath ? `${folderPath}/${title}` : title),
			);
	}
	return { ids, skipped, workspace };
}

function inventoryText(included: string[], omissions: number) {
	return [
		"Workspace download",
		"",
		`Files in this ZIP (${included.length}):`,
		...(included.length ? included.map((path) => `  ${path}`) : ["  none"]),
		"",
		omissions
			? `Some content did not fit or could not be exported. See "${notesFilename}".`
			: "Items left out due to export limits or errors: none.",
		"",
		"Not included: apps, change records, memory and version history.",
		"Items you cannot open are not listed.",
		"",
	].join("\n");
}

async function buildZip(context: BaseContext, input: OutputZipSelection) {
	const workspaceScope = !input.outputIds && !input.folderPath;
	const selected = input.outputIds
		? {
				ids: [...new Set(input.outputIds)],
				skipped: [] as string[],
				workspace: undefined,
			}
		: input.folderPath
			? {
					ids: await folderFileIds(
						context,
						input.workspaceId!,
						input.folderPath,
					),
					skipped: [] as string[],
					workspace: undefined,
				}
			: await workspaceFiles(context, input.workspaceId!);
	const { ids } = selected;
	const entries: Record<string, Uint8Array> = Object.create(null);
	const usedPaths = new Set([
		notesFilename.toLowerCase(),
		inventoryFilename.toLowerCase(),
		...(workspaceScope ? ["chats", "tasks.csv"] : []),
	]);
	const folders = new Map<string, string>();
	function uniquePath(parent: string, rawName: string, file: boolean) {
		const name = safeName(rawName);
		const dot = file ? name.lastIndexOf(".") : -1;
		const extension =
			dot > 0 && strToU8(name.slice(dot)).length < 24 ? name.slice(dot) : "";
		let stem = extension ? name.slice(0, -extension.length) : name;
		// Leave room in a portable 255-byte name for the extension and a collision suffix.
		const stemBytes = strToU8(stem);
		if (stemBytes.length > 220)
			stem = new TextDecoder()
				.decode(stemBytes.subarray(0, 220))
				.replace(/�$/, "")
				.replace(/[. ]+$/, "");
		let path = `${parent}${stem}${extension}`;
		for (let suffix = 2; usedPaths.has(path.toLowerCase()); suffix++)
			path = `${parent}${stem} (${suffix})${extension}`;
		usedPaths.add(path.toLowerCase());
		return path;
	}
	function archiveFolder(path: string | null) {
		if (!path) return "";
		let rawPath = "";
		let parent = "";
		for (const name of path.split("/")) {
			rawPath += `${name}/`;
			const folder =
				folders.get(rawPath) ?? `${uniquePath(parent, name, false)}/`;
			folders.set(rawPath, folder);
			parent = folder;
		}
		return parent;
	}

	let remaining = byteLimit;
	let readable = 0;
	const omissions: string[] = selected.skipped.map(
		(label) =>
			`${label}: not included, because one ZIP holds at most ${OS_OUTPUT_ZIP_FILE_LIMIT} files.`,
	);
	for (const id of ids) {
		let output: OsOutputRow;
		let revision: Awaited<ReturnType<typeof readVisibleOutputRevision>>;
		try {
			output = await requireOutput(context, id, undefined, input.workspaceId);
			if (
				input.folderPath &&
				(output.status !== "active" ||
					!folderMatches(input.folderPath, output.folderPath))
			)
				continue;
			revision = await readVisibleOutputRevision(context, output);
		} catch (error) {
			if (input.outputIds) omissions.push(`File ${id}: unavailable.`);
			else if (
				!(error instanceof ORPCError) ||
				!["NOT_FOUND", "FORBIDDEN"].includes(error.code)
			)
				omissions.push("A file could not be read.");
			continue;
		}
		readable++;
		const label = JSON.stringify(
			output.folderPath ? `${output.folderPath}/${output.title}` : output.title,
		);
		try {
			const entry = await zipEntry(context, output, revision, remaining);
			if (entry && entry.bytes.byteLength <= remaining) {
				entries[
					uniquePath(archiveFolder(output.folderPath), entry.name, true)
				] = entry.bytes;
				remaining -= entry.bytes.byteLength;
			} else {
				omissions.push(
					`${label}: would exceed the ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB limit.`,
				);
			}
		} catch {
			omissions.push(
				`${label}: the original file or Office export was unavailable.`,
			);
		}
	}
	if (selected.workspace) {
		const tasks = await workspaceTasksCsv(
			context,
			selected.workspace,
			remaining,
		);
		if (tasks?.bytes) {
			entries["Tasks.csv"] = tasks.bytes;
			remaining -= tasks.bytes.byteLength;
		}
		if (tasks?.truncated) omissions.push("Some tasks did not fit in the ZIP.");
		let chats = 0;
		for await (const read of workspaceChatMarkdown(
			context,
			selected.workspace,
		)) {
			if (chats === OS_OUTPUT_ZIP_CHAT_LIMIT) {
				omissions.push(
					`One ZIP holds at most ${OS_OUTPUT_ZIP_CHAT_LIMIT} chat transcripts.`,
				);
				break;
			}
			const chat = await read(remaining);
			if (!chat) continue;
			if ("tooLarge" in chat) {
				omissions.push("A chat transcript did not fit in the ZIP.");
				continue;
			}
			entries[uniquePath("Chats/", chat.name, true)] = chat.bytes;
			remaining -= chat.bytes.byteLength;
			chats++;
		}
	}
	if (!workspaceScope && !readable && !omissions.length)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"No downloadable files were found in this folder.",
		);
	if (omissions.length)
		entries[notesFilename] = strToU8(`${omissions.join("\n")}\n`);
	if (workspaceScope)
		entries[inventoryFilename] = strToU8(
			inventoryText(
				Object.keys(entries).filter((path) => path !== notesFilename),
				omissions.length,
			),
		);
	const filename = `${safeName(input.folderPath?.split("/").at(-1) ?? selected.workspace?.name ?? "Files")}.zip`;
	// Most entries are already compressed. Store them as-is to bound CPU usage.
	const bytes = zipSync(entries, { level: 0 });
	return new Response(bytes, {
		headers: {
			"Content-Type": "application/zip",
			"Content-Disposition": `attachment; filename="Files.zip"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}`,
			"Cache-Control": "private, no-store",
			"Content-Security-Policy": "sandbox; default-src 'none'",
			"X-Content-Type-Options": "nosniff",
			"X-Tedix-Zip-Omissions": String(omissions.length),
		},
	});
}

// The HTTP route calls this in process to reuse RPC authentication and input
// validation. Only the link is an RPC operation; the archive is a raw response.
export const outputZipAttachment = base
	.use(withAuth)
	.use(AUTHZ.osRead)
	.input(OutputZipSelectionSchema)
	.handler(({ context, input }) => buildZip(context, input));
