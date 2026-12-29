/**
 * Views the workspace agent shows in its chat answer. A view is the same
 * MCP Apps result Code Mode returns: data plus a json-render layout or
 * sandboxed HTML/CSS, addressed by a generated `ui://widgets/mcp-app/…`
 * resource. The chat renders it in the sandboxed widget frame tedi chat
 * already uses; nothing here runs code or writes workspace data.
 */

import { CallNotApplied } from "./call-failure";
import { INTERACTIVE_PREVIEW_LAYOUT_ID } from "@tedix/api-contract/utils/generated-reply-guidance";
import { normalizeGeneratedReplySpec } from "@tedix/api-contract/utils/generated-reply-spec";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { defaultLayoutSpec } from "./view-layout";

export const MAX_VIEWS_PER_TURN = 3;
export const MAX_VIEW_BYTES = 64 * 1024;

export interface ShownView {
	viewId: string;
	appSlug: string;
	resourceUri: string;
	title: string;
	/** Structured content handed to the frame. */
	toolResult: Record<string, unknown>;
}

function slug(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "view"
	);
}

/**
 * Validate the model's input and shape the result the chat frame renders.
 * `appSlug` is the workspace organization's own gateway app: the MCP host
 * serves a person's session only for apps of the organization it was issued
 * for, so a view addressed to another organization's app cannot load.
 */
export function buildView(
	input: unknown,
	viewId: string,
	appSlug: string,
): ShownView {
	if (!isRecord(input))
		throw new CallNotApplied("views.show needs an input object");
	const title =
		typeof input.title === "string" && input.title.trim()
			? input.title.trim().slice(0, 120)
			: null;
	if (!title) throw new CallNotApplied("views.show needs a title");
	const summary =
		typeof input.summary === "string" && input.summary.trim()
			? input.summary.trim().slice(0, 500)
			: undefined;
	const data = Array.isArray(input.data)
		? input.data.every(isRecord)
			? { rows: input.data }
			: null
		: isRecord(input.data)
			? input.data
			: // Custom HTML and a layout can hold their own values.
				input.data === undefined &&
				  (input.html !== undefined || input.layoutSpec !== undefined)
				? {}
				: null;
	if (!data)
		throw new CallNotApplied(
			"views.show needs data as an object or an array of records",
		);
	const {
		generatedMcpApp: _generatedMcpApp,
		generatedInteractivePreview: _generatedInteractivePreview,
		layoutSpec: _layoutSpec,
		...viewData
	} = data;
	const html = typeof input.html === "string" ? input.html.trim() : "";
	if (
		input.interactive !== undefined &&
		(typeof input.interactive !== "boolean" || !html)
	)
		throw new CallNotApplied(
			"views.show interactive must be a boolean and requires HTML",
		);
	if (
		input.html !== undefined &&
		(!html || !summary || input.layoutSpec !== undefined)
	)
		throw new CallNotApplied(
			"Custom views need non-empty html and a plain-text summary; omit layoutSpec",
		);
	const validation = html
		? undefined
		: normalizeGeneratedReplySpec(
				input.layoutSpec === undefined
					? defaultLayoutSpec(title, summary, viewData)
					: input.layoutSpec,
				viewData,
			);
	if (validation && !validation.valid)
		throw new CallNotApplied(
			`Invalid layoutSpec: ${validation.issues.join("; ")}`,
		);
	const interactive = input.interactive === true;
	const layoutId = slug(title);
	const route = html
		? interactive
			? INTERACTIVE_PREVIEW_LAYOUT_ID
			: "generated-app"
		: ["generated-app", "sidebar-app"].includes(layoutId)
			? `view-${layoutId}`
			: layoutId;
	const toolResult = {
		...viewData,
		title,
		...(summary ? { summary } : {}),
		...(html
			? interactive
				? { generatedInteractivePreview: { html } }
				: { generatedMcpApp: { html, renderMode: "sandboxed-html-css" } }
			: { layoutSpec: validation?.layoutSpec }),
	};
	const bytes = new TextEncoder().encode(JSON.stringify(toolResult)).length;
	if (bytes > MAX_VIEW_BYTES)
		throw new CallNotApplied(
			`View data is ${bytes} bytes; keep it under ${MAX_VIEW_BYTES} (show fewer rows or columns)`,
		);
	return {
		viewId,
		appSlug,
		resourceUri: `ui://widgets/mcp-app/${appSlug}/r/${route}.html`,
		title,
		toolResult,
	};
}
