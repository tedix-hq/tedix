import {
	getOrganizationProfile,
	getOrganizationOsTheme,
} from "@tedix/db/queries/organizations/records";
import { Buffer } from "node:buffer";
import { presentationSlideTextLength } from "@tedix/api-contract/schemas/os-output-presentation";
import { OS_SLIDE_MAX_TEXT_CHARS } from "@tedix/api-contract/utils/os-output-limits";
import { readableDocument } from "@tedix/api-contract/utils/os-document-template";
import { richTextFromBlocks } from "@tedix/api-contract/utils/os-document";
import { withSlideSheetValues } from "@tedix/api-contract/utils/slide-sheet-values";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";
import { call, implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsOutputExportFormat,
	type OsOutputKind,
	type OsOutputRevision,
	OS_OUTPUT_EXPORT_FORMAT_KINDS,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import {
	isUsableScreenshot,
	runBrowserQuickAction,
} from "../../integrations/browser-run/client";
import {
	inlineOsExportImages,
	inlineOsOutputAssets,
	type OsExportAssetReader,
} from "../../lib/os-export-images";
import { outputAssetReader } from "../../services/os-output-assets";
import { OS_EXPORT_RESOURCE_WAIT } from "../../lib/os-export-browser-resources";
import { renderOsOutputHtml } from "../../lib/os-output-html";
import {
	mapOsOutputRevisionRow,
	mapOsOutputRow,
} from "../../services/os-output-library";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { outputsListComments } from "./os-output-comments";
import { readExportWorkspaceFiles } from "./os-output-export-workspace-files";
import { requireSharedOutput } from "./workspace-guards";
import { requireCurrentOutputRevision } from "./os-output-edits";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const authorOs = authed.use(AUTHZ.osAuthor);

const EXPORT_CONTENT_TYPES = {
	pdf: "application/pdf",
	png: "image/png",
	markdown: "text/markdown; charset=utf-8",
	html: "text/html; charset=utf-8",
	csv: "text/csv; charset=utf-8",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const satisfies Record<OsOutputExportFormat, string>;

/**
 * Print or photograph the output through Browser Rendering. Only `pdf` and
 * `png` come through here: they are renderings of a laid-out page, and that
 * layout is exactly what an Office file must not be made of.
 */
async function renderExportBytes(
	context: BaseContext,
	output: OsOutputRow,
	revision: OsOutputRevision,
	format: "pdf" | "png",
	organization: PresentationAppearance,
	readAsset: OsExportAssetReader,
	revisionHeader: boolean,
) {
	const saved = revision.content;
	if (format === "pdf" && saved.kind === "presentation") {
		const slides = saved.deck?.slides ?? saved.slides;
		if (slides.length && slides.every((slide) => slide.skipped))
			throw createError(ErrorCodes.BAD_REQUEST, "All slides are skipped.");
	}
	if (!context.env.BROWSER) {
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Output export requires Browser Rendering; the BROWSER binding is not configured",
		);
	}
	const content = await inlineOsExportImages(revision.content, readAsset);
	const workspaceFiles =
		format === "pdf" && content.kind === "document"
			? await readExportWorkspaceFiles(
					context,
					output,
					(content.richText ??= richTextFromBlocks(content.blocks)).content,
				)
			: undefined;
	const html = renderOsOutputHtml(
		mapOsOutputRow(output),
		{
			...revision,
			content,
		},
		organization,
		{
			loadBodyFont: true,
			revisionHeader,
			omitSkippedSlides: format === "pdf",
			workspaceFiles,
		},
	);
	let response: Response;
	let bytes: Uint8Array;
	try {
		response = await runBrowserQuickAction(
			context.env.BROWSER,
			format === "pdf" ? "pdf" : "screenshot",
			{
				html,
				...OS_EXPORT_RESOURCE_WAIT,
				...(format === "png" && content.kind === "presentation"
					? {
							viewport: { width: 1200, height: 675 },
							screenshotOptions: { fullPage: true },
						}
					: {}),
				...(format === "pdf"
					? { pdfOptions: { preferCSSPageSize: true, printBackground: true } }
					: {}),
			},
		);
		bytes = new Uint8Array(await response.arrayBuffer());
	} catch (error) {
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Browser Rendering failed to export the output",
			error,
		);
	}
	if (format === "png") {
		const responseType =
			response.headers.get("content-type") ?? EXPORT_CONTENT_TYPES.png;
		if (!isUsableScreenshot(bytes, responseType)) {
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				`Browser Rendering returned an unusable image (${responseType}, ${bytes.byteLength} bytes)`,
			);
		}
	} else if (bytes.byteLength === 0) {
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			"Browser Rendering returned an empty PDF",
		);
	}
	return { bytes, privateExport: Boolean(workspaceFiles?.size) };
}

async function preparePresentationAppearance(
	context: BaseContext,
	output: OsOutputRow,
	revision: OsOutputRevision,
): Promise<PresentationAppearance> {
	if (output.kind !== "presentation") return {};
	const [profile, appearance] = await Promise.all([
		getOrganizationProfile(context.db, output.organizationId),
		getOrganizationOsTheme(context.db, output.organizationId),
	]);
	const name = profile?.name;
	const logoUrl = profile?.logoUrl;
	if (revision.content.kind === "presentation") {
		for (const slide of revision.content.deck?.slides ?? []) {
			for (const element of slide.elements) {
				if (element.type === "logo") {
					element.src ??= logoUrl ?? undefined;
					element.type = element.src ? "image" : "text";
					element.text = name ?? "";
				}
			}
		}
	}
	return { name, logoUrl, appearance };
}

export async function renderOfficeExport(
	context: BaseContext,
	output: OsOutputRow,
	revision: OsOutputRevision,
	format: "docx" | "xlsx" | "pptx",
	organization?: PresentationAppearance,
) {
	const { buildOsOutputOfficeExport } =
		await import("../../lib/os-output-office");
	const { prepareOsPptxImages, rasterizeOsPptxImage } =
		await import("../../lib/os-pptx-images");
	const readAsset = outputAssetReader({
		organizationId: output.organizationId,
		outputId: output.id,
	});
	organization ??= await preparePresentationAppearance(
		context,
		output,
		revision,
	);
	return buildOsOutputOfficeExport(
		format,
		format === "pptx"
			? await prepareOsPptxImages(
					revision.content,
					context.env.BROWSER,
					readAsset,
				)
			: await inlineOsOutputAssets(revision.content, readAsset),
		output.title,
		organization,
		format === "pptx" && context.env.BROWSER
			? (source, width, height) =>
					rasterizeOsPptxImage(context.env.BROWSER, source, width, height)
			: undefined,
	);
}

export const outputsExport = authorOs.outputs.export.handler(
	async ({ input, context }) => {
		const output = await requireSharedOutput(
			context,
			input.outputId,
			"comment",
		);
		if (
			input.expectedWorkspaceId !== undefined &&
			input.expectedWorkspaceId !== output.workspaceId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This file moved to another workspace. Reopen it before exporting.",
			);
		// The kind gate runs before anything else is loaded or rendered: a
		// `.pptx` of a spreadsheet is not a degraded export, it is a category
		// error, and hiding the button in one client is not a refusal.
		const applicableKinds: readonly OsOutputKind[] =
			OS_OUTPUT_EXPORT_FORMAT_KINDS[input.format];
		if (!applicableKinds.includes(output.kind)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`${input.format} export applies to ${applicableKinds.join(", ")} outputs; this output is a ${output.kind}`,
			);
		}
		if (
			input.includeComments &&
			input.format !== "docx" &&
			input.format !== "xlsx"
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Comments can only be included in Word and Excel exports.",
			);
		if (input.includeSuggestions !== undefined && input.format !== "docx")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Open suggestions can only be included in Word exports.",
			);
		const revisionRow = await requireCurrentOutputRevision(context, output);
		const revision = mapOsOutputRevisionRow(revisionRow);
		if (
			input.expectedRevision !== undefined &&
			input.expectedRevision !== revision.revision
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The saved revision changed. Reload before exporting.",
			);
		const excludeSuggestions = input.includeSuggestions === false;
		if (revision.content.kind === "document") {
			// Word gets the fields themselves, so they survive a round trip.
			if (input.format !== "docx")
				revision.content = readableDocument(revision.content);
			else if (excludeSuggestions)
				revision.content = { ...revision.content, suggested: undefined };
		}
		if (input.linkedSheetView) {
			if (
				revision.content.kind !== "presentation" ||
				input.expectedRevision === undefined
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Linked values require a presentation and its saved revision",
				);
			const { deck } = revision.content;
			for (const { slideId, elementId, values } of input.linkedSheetView) {
				const slide = deck.slides.find(({ id }) => id === slideId);
				const index =
					slide?.elements.findIndex(({ id }) => id === elementId) ?? -1;
				const element = slide?.elements[index];
				if (
					!slide ||
					!element?.props?.sheetSource ||
					element.type !== values.kind
				)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"Linked element is not in the saved presentation",
					);
				slide.elements[index] = withSlideSheetValues(element, values);
			}
			if (
				deck.slides.some(
					(slide) =>
						presentationSlideTextLength(slide) > OS_SLIDE_MAX_TEXT_CHARS,
				)
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Linked values exceed the slide text limit",
				);
		}
		let selectedSheetIndex: number | undefined;
		if (input.sheetId) {
			if (input.format !== "csv") {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"sheetId is valid only for CSV exports",
				);
			}
			selectedSheetIndex =
				revision.content.kind === "sheet"
					? revision.content.workbook?.sheets.findIndex(
							(sheet) => !sheet.hidden && sheet.id === input.sheetId,
						)
					: undefined;
			if (selectedSheetIndex === undefined || selectedSheetIndex < 0) {
				throw createError(ErrorCodes.BAD_REQUEST, "Sheet not found");
			}
		}
		const revisionHeader = input.revisionHeader === true;
		if (
			revisionHeader &&
			((output.kind !== "document" && output.kind !== "sheet") ||
				(input.format !== "pdf" &&
					input.format !== "png" &&
					input.format !== "html"))
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"revisionHeader is valid only for pdf, png and html exports of documents and sheets",
			);
		}
		const organization = await preparePresentationAppearance(
			context,
			output,
			revision,
		);
		const readAsset = outputAssetReader({
			organizationId: output.organizationId,
			outputId: output.id,
		});
		let bytes: Uint8Array;
		let privateExport = false;
		let extension: string = input.format === "markdown" ? "md" : input.format;
		let contentType: string = EXPORT_CONTENT_TYPES[input.format];
		let commentCounts: { included: number; skipped: number } | undefined;
		if (
			input.includeComments &&
			(revision.content.kind === "document" ||
				revision.content.kind === "sheet")
		) {
			const { threads } = await call(
				outputsListComments,
				{ outputId: output.id, resolved: false },
				{ context },
			);
			const current = await requireSharedOutput(context, output.id, "comment");
			if (
				current.currentRevisionId !== revisionRow.id ||
				current.workspaceId !== output.workspaceId
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"The saved revision changed. Reload before exporting.",
				);
			if (revision.content.kind === "sheet") {
				const { buildXlsxWithComments } = await import("../../lib/ooxml/xlsx");
				({ bytes, commentCounts } = await buildXlsxWithComments(
					revision.content,
					threads,
				));
			} else {
				const content = await inlineOsOutputAssets(revision.content, readAsset);
				const { buildDocx } = await import("../../lib/ooxml/docx");
				({ bytes, commentCounts } = await buildDocx(
					content,
					output.title,
					threads,
				));
			}
		} else if (input.format === "pdf" || input.format === "png") {
			({ bytes, privateExport } = await renderExportBytes(
				context,
				output,
				revision,
				input.format,
				organization,
				readAsset,
				revisionHeader,
			));
		} else if (input.format === "csv" && revision.content.kind === "sheet") {
			const { buildOsSheetCsv } = await import("../../lib/os-output-csv");
			({ bytes, extension, contentType } = await buildOsSheetCsv(
				revision.content,
				input.sheetId,
			));
		} else if (
			(input.format === "markdown" || input.format === "html") &&
			revision.content.kind === "document"
		) {
			const content = await inlineOsExportImages(revision.content, readAsset);
			const { renderOsDocumentMarkdown } =
				await import("@tedix/api-contract/utils/os-output-markdown");
			bytes = new TextEncoder().encode(
				input.format === "markdown"
					? renderOsDocumentMarkdown(content)
					: renderOsOutputHtml(
							mapOsOutputRow(output),
							{ ...revision, content },
							{},
							{ revisionHeader },
						),
			);
		} else if (input.format === "html" && revision.content.kind === "sheet") {
			const content = await inlineOsOutputAssets(revision.content, readAsset);
			bytes = new TextEncoder().encode(
				renderOsOutputHtml(
					mapOsOutputRow(output),
					{ ...revision, content },
					{},
					{ revisionHeader },
				),
			);
		} else if (
			input.format === "html" &&
			revision.content.kind === "presentation"
		) {
			// The same page the PDF is printed from, with every image inlined,
			// so the file opens on its own.
			const content = await inlineOsExportImages(revision.content, readAsset);
			bytes = new TextEncoder().encode(
				renderOsOutputHtml(
					mapOsOutputRow(output),
					{ ...revision, content },
					organization,
				),
			);
		} else if (
			input.format === "xlsx" ||
			input.format === "docx" ||
			input.format === "pptx"
		) {
			bytes = await renderOfficeExport(
				context,
				output,
				revision,
				input.format,
				organization,
			);
		} else {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Export format does not match stored content",
			);
		}
		const tabSuffix =
			selectedSheetIndex !== undefined ? `-tab-${selectedSheetIndex + 1}` : "";
		// Comments can change independently of the saved revision.
		// Clean and tracked copies of the same revision must not overwrite each other.
		const suffix = commentCounts
			? `-comments-${crypto.randomUUID()}`
			: excludeSuggestions
				? "-clean"
				: revisionHeader
					? "-header"
					: "";
		const file = `rev-${revision.revision}${tabSuffix}${suffix}.${extension}`;
		// Embedded workspace files and open linked values have their own access
		// rules. Return the caller's copy without writing a shared export.
		if (privateExport || input.linkedSheetView)
			return {
				key: "",
				url: "",
				format: input.format,
				revision: revision.revision,
				sizeBytes: bytes.byteLength,
				inline: {
					filename: privateExport ? file : `view-${file}`,
					mimeType: contentType,
					base64: Buffer.from(bytes).toString("base64"),
				},
			};
		const key = `os-exports/${output.organizationId}/${output.id}/${file}`;
		await context.env.R2_BUCKET.put(key, bytes, {
			httpMetadata: { contentType },
			customMetadata: {
				organizationId: output.organizationId,
				outputId: output.id,
				revision: String(revision.revision),
				exportedAt: new Date().toISOString(),
			},
		});
		return {
			key,
			...(commentCounts ? { commentCounts } : {}),
			...(excludeSuggestions ? { suggestionsExcluded: true as const } : {}),
			format: input.format,
			revision: revision.revision,
			sizeBytes: bytes.byteLength,
			// Built on the configured public origin, never the request URL: a
			// service-binding or OS-proxy call arrives as `https://api/...`,
			// which no browser can open.
			url: new URL(
				`/os-exports/${output.id}/${file}`,
				context.env.API_URL,
			).toString(),
		};
	},
);
