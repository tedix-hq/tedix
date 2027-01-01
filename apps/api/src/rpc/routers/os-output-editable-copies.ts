import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { officeFileFormat } from "@tedix/api-contract/utils/office-file-format";
import { isTextFile } from "@tedix/api-contract/utils/workspace-file-text";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { OS_OUTPUT_BATCH_LIMIT } from "@tedix/api-contract/schemas/os-output-bulk";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { keyedRowId } from "../keyed-create";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { createWorkspaceOutput } from "./os-output-content-writes";
import { requireCurrentOutputRevision } from "./os-output-edit-revisions";
import { listFolderArchiveFiles } from "./os-output-folders";
import { setOutputArchived } from "./os-output-metadata";
import { requirePublishedFile } from "./os-workspace-files";
import { requireOutput, requireWorkspace } from "./workspace-guards";
import { outputRefusal } from "./os-output-batch";
import { getOsOutputInWorkspace } from "../../services/workspace-output-storage-reads";
import { queryDb } from "./workspace-request-context";

const os = implement(osWorkspacesContract)
	.$context<BaseContext>()
	.use(withAuth)
	.use(osAudit(OS_WORKSPACES_AUDIT));
const read = os.use(AUTHZ.osRead);
const write = os.use(AUTHZ.osAuthor);

const OFFICE_MAX_BYTES = 20 * 1024 * 1024;

function readFailure(message: string) {
	return createError(ErrorCodes.BAD_REQUEST, message);
}

async function prepareUpload(
	context: BaseContext,
	workspaceId: string,
	output: Awaited<ReturnType<typeof requireOutput>>,
	expectedRevisionId?: string,
) {
	if (output.status !== "active") throw readFailure("This upload is archived.");
	if (expectedRevisionId && output.currentRevisionId !== expectedRevisionId)
		throw readFailure(
			"This upload changed. Review the new version before copying it.",
		);

	const revision = await requireCurrentOutputRevision(context, output);
	const source = OsOutputContentSchema.parse(JSON.parse(revision.content));
	if (source.kind !== "document" || source.file?.workspaceId !== workspaceId)
		throw readFailure(
			"Only uploaded Word, Excel, PowerPoint and text files can be copied.",
		);

	const { organizationId } = output;
	const resourceId = source.file.resourceId;
	const { filename, mimeType, size } = await requirePublishedFile(
		context,
		organizationId,
		workspaceId,
		resourceId,
	);
	const format = officeFileFormat(filename, mimeType);
	if (!format && !isTextFile(filename, mimeType))
		throw readFailure("This file format does not have an editable copy.");

	const { textFileCopy, TEXT_COPY_MAX_BYTES, MARKDOWN_COPY_CHANGES } =
		await import("@tedix/document-model/text-file-copy");
	if (size > (format ? OFFICE_MAX_BYTES : TEXT_COPY_MAX_BYTES))
		throw readFailure(
			format
				? "This file exceeds the 20 MiB copy limit."
				: "This file exceeds the 1 MiB text copy limit.",
		);

	const object = await context.env.SKILL_ARTIFACTS.get(
		workspaceFileKey(organizationId, workspaceId, resourceId),
	);
	if (!object || object.size !== size)
		throw readFailure("The whole file could not be read.");
	const bytes = new Uint8Array(await object.arrayBuffer());
	const title =
		filename
			.replace(/\.[a-z0-9]+$/i, "")
			.trim()
			.slice(0, 120)
			.toWellFormed()
			.trimEnd() || "Untitled";
	try {
		if (format) {
			const { readOfficeCopySource, prepareOfficeCopy } =
				await import("@tedix/document-model/prepare-file-copy");
			const { content, tracked } = await readOfficeCopySource(
				bytes,
				format,
				true,
			);
			const copy = prepareOfficeCopy(filename, content, tracked);
			const changes = /\.xlsm$/i.test(filename)
				? [...copy.changes, "The copy leaves out Excel macros."]
				: copy.changes;
			return {
				title: copy.title,
				changes,
				notes: copy.notes,
				kind: copy.kind,
				...copy.contentForCopy(),
				revision,
			};
		}
		const markdown = /\.(md|markdown)$/i.test(filename);
		return {
			title,
			changes: markdown ? MARKDOWN_COPY_CHANGES : [],
			notes: [],
			kind: "document" as const,
			content: textFileCopy(bytes, markdown ? "markdown" : "plain"),
			comments: [],
			excelComments: [],
			revision,
		};
	} catch (error) {
		if (error instanceof Error && !format) throw readFailure(error.message);
		throw readFailure("The file could not be read as an editable copy.");
	}
}

async function eachFile<T>(
	outputIds: readonly string[],
	apply: (outputId: string, label: { title: string }) => Promise<T>,
) {
	const files: (T | { outputId: string; title: string; error: string })[] = [];
	// A single Office file may unpack a large workbook or many slide images.
	for (const outputId of new Set(outputIds)) {
		const label = { title: outputId };
		try {
			files.push(await apply(outputId, label));
		} catch (error) {
			files.push({
				outputId,
				title: label.title,
				error: outputRefusal(outputId, error).message,
			});
		}
	}
	return files;
}

async function folderUploadIds(
	context: BaseContext,
	organizationId: string,
	workspaceId: string,
	folderPath: string,
) {
	const ids = [
		...(await listFolderArchiveFiles(context, workspaceId, folderPath)).keys(),
	];
	if (!ids.length) return [];
	const uploads: string[] = [];
	const limit = 200;
	for (let offset = 0; ; offset += limit) {
		const resources = await listOsWorkspaceResources(queryDb(context), {
			organizationId,
			workspaceId,
			status: "active",
			ids,
			limit,
			offset,
		});
		for (const row of resources)
			if (row.providerId === "tedix" && row.resourceType === "file")
				uploads.push(row.id);
		if (uploads.length > OS_OUTPUT_BATCH_LIMIT)
			throw readFailure(
				`Select up to ${OS_OUTPUT_BATCH_LIMIT} uploads at a time.`,
			);
		if (resources.length < limit) return uploads;
	}
}

export const previewEditableCopies = read.outputs.previewEditableCopies.handler(
	async ({ input, context }) => {
		const { workspaceId } = input;
		const { organizationId } = await requireWorkspace(context, workspaceId);
		const outputIds =
			input.outputIds ??
			(await folderUploadIds(
				context,
				organizationId,
				workspaceId,
				input.folderPath!,
			));
		const files = await eachFile(outputIds, async (outputId, label) => {
			const output = await requireOutput(
				context,
				outputId,
				undefined,
				workspaceId,
			);
			label.title = output.title;
			const copy = await prepareUpload(context, workspaceId, output);
			return {
				outputId,
				title: label.title,
				revisionId: copy.revision.id,
				folderPath: output.folderPath,
				changes: copy.changes,
				notes: copy.notes,
			};
		});
		return { batchId: crypto.randomUUID(), files };
	},
);

function copyOutputId(
	context: BaseContext,
	organizationId: string,
	workspaceId: string,
	batchId: string,
	outputId: string,
) {
	return keyedRowId(
		context,
		"os-editable-copy",
		organizationId,
		JSON.stringify([
			workspaceId,
			batchId,
			outputId,
			context.authType === "apikey" ? context.apiKey?.id : undefined,
		]),
	);
}

export const makeEditableCopies = write.outputs.makeEditableCopies.handler(
	async ({ input, context }) => {
		const { workspaceId, batchId } = input;
		if (
			context.workspaceFileSourceId &&
			context.workspaceFileSourceId !== workspaceId
		)
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		const { organizationId } = await requireWorkspace(context, workspaceId);
		const revisions = new Map(
			input.files.map(({ outputId, revisionId }) => [outputId, revisionId]),
		);
		const files = await eachFile(
			[...revisions.keys()],
			async (outputId, label) => {
				const copyId = await copyOutputId(
					context,
					organizationId,
					workspaceId,
					batchId,
					outputId,
				);
				const saved = await getOsOutputInWorkspace(
					queryDb(context),
					{ organizationId, workspaceId },
					copyId,
				);
				if (saved) {
					await requireCurrentOutputRevision(context, saved, undefined, false);
					return { outputId, title: saved.title, copyId };
				}

				const output = await requireOutput(
					context,
					outputId,
					undefined,
					workspaceId,
				);
				label.title = output.title;
				const copy = await prepareUpload(
					context,
					workspaceId,
					output,
					revisions.get(outputId),
				);
				// Read the folder again after conversion so a move during the read is reflected in the copy.
				const latest = await requireOutput(
					context,
					outputId,
					undefined,
					workspaceId,
				);
				if (
					latest.status !== "active" ||
					latest.currentRevisionId !== copy.revision.id
				)
					throw readFailure(
						"This upload changed. Review the new version before copying it.",
					);
				await createWorkspaceOutput(
					context,
					{
						workspaceId,
						kind: copy.kind,
						title: copy.title,
						content: copy.content,
						importedWordComments: copy.comments,
						importedExcelComments: copy.excelComments,
					},
					{
						outputId: copyId,
						folderPath: latest.folderPath,
						accessEnvelope: copy.revision.accessEnvelope,
					},
				);
				return { outputId, title: label.title, copyId };
			},
		);
		return { batchId, files };
	},
);

export const undoEditableCopies = write.outputs.undoEditableCopies.handler(
	async ({ input, context }) => {
		const { workspaceId, batchId, outputIds } = input;
		if (
			context.workspaceFileSourceId &&
			context.workspaceFileSourceId !== workspaceId
		)
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		const { organizationId } = await requireWorkspace(context, workspaceId);
		const files = await eachFile(outputIds, async (outputId, label) => {
			const copyId = await copyOutputId(
				context,
				organizationId,
				workspaceId,
				batchId,
				outputId,
			);
			const scopedContext = { ...context, workspaceFileSourceId: workspaceId };
			const copy = await requireOutput(
				scopedContext,
				copyId,
				undefined,
				workspaceId,
			);
			label.title = copy.title;
			await requireCurrentOutputRevision(scopedContext, copy, undefined, false);
			await setOutputArchived(scopedContext, copyId, true);
			return { outputId, copyId };
		});
		return { files };
	},
);
