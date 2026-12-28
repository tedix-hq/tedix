import {
	LAYOUT_CATALOG_COMPONENTS,
	LAYOUT_CATALOG_JSON_SCHEMA,
	LAYOUT_CATALOG_YAML_PROMPT,
} from "@tedix/api-contract/generated/layout-catalog-prompt";
import {
	GENERATED_REPLY_GUIDANCE,
	INTERACTIVE_PREVIEW_LAYOUT_ID,
} from "@tedix/api-contract/utils/generated-reply-guidance";
import { GENERATED_REPLY_ACTIONS } from "@tedix/api-contract/utils/generated-reply-spec";
import { trimmedString } from "@tedix/worker-kit/text";
import {
	codeModeViewResultMeta,
	normalizeUiViewApp,
} from "./codemode-ui-layout-inference";
import type { ServerContext } from "./server-context";
import { asRecord } from "@tedix/api-contract/utils/is-record";

const GENERATED_MCP_APP_HTML_CHAR_CAP = 4_000;

interface UiMcpAppInput {
	appId?: string;
	appName?: string;
	appSlug?: string;
	data?: Record<string, unknown>;
	html: string;
	interactive: boolean;
	logoUrl?: string;
	summary: string;
	title: string;
}

const DEFAULT_UI_CATALOG_COMPONENTS = [
	"Stack",
	"Grid",
	"Card",
	"Text",
	"DataTable",
	"DataChart",
	"StatGrid",
	"KeyValuePanel",
	"BarList",
	"StatusTimeline",
	"Accordion",
	"Switch",
] as const;

export function codeModeUiCatalog(input: unknown): Record<string, unknown> {
	const rawComponents = asRecord(input)?.components;
	const requested = Array.isArray(rawComponents)
		? rawComponents.filter(
				(value): value is string => typeof value === "string",
			)
		: [];
	const selected = requested.length
		? requested
		: [...DEFAULT_UI_CATALOG_COMPONENTS];
	const allowed = new Set<string>(LAYOUT_CATALOG_COMPONENTS);
	const componentDefinitions = selected
		.filter(
			(name, index, names) =>
				allowed.has(name) && names.indexOf(name) === index,
		)
		.slice(0, 12)
		.map((name) =>
			LAYOUT_CATALOG_YAML_PROMPT.split("\n").find((line) =>
				line.startsWith(`- ${name}:`),
			),
		)
		.filter((line): line is string => Boolean(line));
	return {
		components: [...LAYOUT_CATALOG_COMPONENTS],
		componentDefinitions,
		actions: [...GENERATED_REPLY_ACTIONS],
		schema: LAYOUT_CATALOG_JSON_SCHEMA,
		rules: [
			"Every spec has root and elements; every element has type, props, and children.",
			"Use only the returned component and action names.",
			"Put runtime values in data and bind them with $state JSON pointers instead of duplicating them in props.",
			...GENERATED_REPLY_GUIDANCE,
			"Every child key and named-slot key must resolve to an element.",
			"Use repeat for state-backed arrays and keep on, visible, repeat, and slots beside props rather than inside it.",
			"Call ui.validate_layout({ layoutSpec, data }) before ui.create_view({ layoutSpec, data, ... }).",
		],
	};
}

export function normalizeUiMcpAppInput(input: unknown): UiMcpAppInput {
	const record = asRecord(input);
	if (!record) throw new Error("ui.create_mcp_app expects an object input.");
	const title = trimmedString(record.title);
	const summary = trimmedString(record.summary);
	const html = typeof record.html === "string" ? record.html.trim() : "";
	if (
		record.interactive !== undefined &&
		typeof record.interactive !== "boolean"
	)
		throw new Error("ui.create_mcp_app interactive must be a boolean.");
	if (!title) throw new Error("ui.create_mcp_app requires a title.");
	if (!summary) {
		throw new Error(
			"ui.create_mcp_app requires a meaningful plain-text summary fallback.",
		);
	}
	if (!html) throw new Error("ui.create_mcp_app requires HTML content.");
	if (html.length > GENERATED_MCP_APP_HTML_CHAR_CAP) {
		throw new Error(
			`ui.create_mcp_app HTML exceeds the ${GENERATED_MCP_APP_HTML_CHAR_CAP.toLocaleString()} character transient limit; shorten the HTML or express the view as a catalog layoutSpec with ui.create_view().`,
		);
	}
	const data = record.data === undefined ? undefined : asRecord(record.data);
	if (record.data !== undefined && !data) {
		throw new Error(
			"ui.create_mcp_app data must be a JSON object when provided.",
		);
	}
	return {
		appId: trimmedString(record.appId),
		appName: trimmedString(record.appName),
		appSlug: trimmedString(record.appSlug),
		...(data ? { data } : {}),
		html,
		interactive: record.interactive === true,
		logoUrl: trimmedString(record.logoUrl),
		summary,
		title,
	};
}

export function createCodeModeMcpApp(
	serverCtx: ServerContext,
	input: UiMcpAppInput,
): Record<string, unknown> {
	const app = normalizeUiViewApp(serverCtx, input);
	const route = input.interactive
		? INTERACTIVE_PREVIEW_LAYOUT_ID
		: "generated-app";
	const resourceUri = `ui://widgets/mcp-app/${app.slug}/r/${route}.html`;
	return {
		...input.data,
		title: input.title,
		summary: input.summary,
		...(input.interactive
			? { generatedInteractivePreview: { html: input.html } }
			: {
					generatedMcpApp: {
						html: input.html,
						renderMode: "sandboxed-html-css",
					},
				}),
		app,
		_meta: codeModeViewResultMeta(app, resourceUri),
	};
}
