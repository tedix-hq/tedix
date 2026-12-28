import type { ToolProvider } from "@cloudflare/codemode";
import { normalizeGeneratedReplySpec } from "@tedix/api-contract/utils/generated-reply-spec";
import {
	codeModeUiCatalog,
	createCodeModeMcpApp,
	normalizeUiMcpAppInput,
} from "./codemode-ui-catalog";
import {
	createCodeModeHealthSweep,
	normalizeUiHealthSweepInput,
} from "./codemode-ui-health-sweep";
import { createCodeModeUiView } from "./codemode-ui-layout-inference";
import { normalizeUiViewInput } from "./codemode-ui-normalize";
import type { ServerContext } from "./server-context";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export const UI_NAMESPACE = "ui";

const UI_PROVIDER_TYPES = [
	"declare namespace ui {",
	"  /** Inspect the model-facing json-render catalog before authoring a custom layoutSpec. Returns component/action names, schema, and compact generation rules. */",
	"  function get_catalog(input?: { components?: string[] }): Promise<{ components: string[]; componentDefinitions: string[]; actions: string[]; schema: Record<string, unknown>; rules: string[] }>;",
	"  /** Create an inline MCP UI/json-render view from data already fetched in this Code Mode run. For a genuinely generated interface, inspect ui.get_catalog(), author layoutSpec, validate it, then return create_view directly. Omit layoutSpec only when an inferred native comparison, chart, dashboard, ranking, timeline, stats, table, or summary is sufficient. */",
	'  function create_view(input: { title?: string; appSlug?: string; appName?: string; appId?: string; logoUrl?: string; layoutId?: string; layoutSpec?: Record<string, unknown>; data: Record<string, unknown> | Array<Record<string, unknown>>; summary?: string; visualKind?: "auto" | "table" | "summary" | "comparison" | "timeline" | "stats" | "details" | "chart" | "timeSeries" | "categoricalCounts" | "rankedMetrics" }): Promise<Record<string, unknown>>;',
	"  /** Create a transient HTML/CSS MCP App when the catalog cannot express the visual. Set interactive: true for a local preview using labeled checkboxes or radios, CSS :checked, and an optional form reset button. Both modes disallow scripts, form submissions, and remote assets. Use host theme variables and provide a meaningful summary. */",
	"  function create_mcp_app(input: { title: string; html: string; interactive?: boolean; summary: string; data?: Record<string, unknown>; appSlug?: string; appName?: string; appId?: string; logoUrl?: string }): Promise<Record<string, unknown>>;",
	"  /** Create a compact visual health sweep after probing multiple MCP app/provider tools. Use this instead of returning raw probe JSON when the user asks whether several tools or namespaces work. */",
	'  function create_health_sweep(input: { title?: string; appSlug?: string; appName?: string; checks: Array<{ namespace?: string; provider?: string; tool?: string; label?: string; status: "ok" | "warning" | "error" | "blocked" | "missing" | "unknown" | string; summary?: string; error?: string; latencyMs?: number }>; summary?: string }): Promise<Record<string, unknown>>;',
	"  /** Validate and auto-fix a json-render layoutSpec before returning it from ui.create_view. */",
	"  function validate_layout(input: { layoutSpec: Record<string, unknown>; data?: Record<string, unknown> }): Promise<{ valid: boolean; issues: string[]; layoutSpec?: Record<string, unknown> }>;",
	"}",
].join("\n");

export const UI_CATALOG_TOOLS = {
	get_catalog: {
		name: "Inspect UI Catalog",
		description:
			"Return the json-render catalog and exact props before building visual answer cards. Includes guidance for Markdown takeaways, json-render comparisons and local what-if controls, and sandboxed HTML/CSS.",
		parameters: {
			type: "object",
			properties: {
				components: {
					type: "array",
					items: { type: "string" },
					maxItems: 12,
					description:
						"Optional component names whose exact props/events/slots definitions should be returned. Defaults to the primary data-visualization components.",
				},
			},
		},
	},
	create_view: {
		name: "Create Visual View",
		description:
			"Create an inline MCP UI/json-render view from data already fetched in Code Mode. Use data: { items: [{ ... }] } for reliable inferred record tables, or pass a bare record array. Scalar-only objects intentionally render as stats or a summary. Use this when a visual table, chart, comparison, carousel, summary, or dashboard is clearer than plain text. Return the object from code so Tedix OS can render it.",
		parameters: {
			type: "object",
			properties: {
				title: { type: "string" },
				appSlug: {
					type: "string",
					description:
						"App slug used for theming and resource URI, for example nosana or tedix-unified.",
				},
				appName: { type: "string" },
				appId: { type: "string" },
				logoUrl: { type: "string" },
				layoutId: {
					type: "string",
					description:
						"Optional stable single-segment route id after /r/. Defaults from title.",
				},
				layoutSpec: {
					type: "object",
					description:
						"Optional json-render layout spec with root and elements. Omit for Tedix to infer a native table or summary layout from data.",
				},
				data: {
					anyOf: [
						{ type: "object" },
						{
							type: "array",
							items: { type: "object" },
						},
					],
					description:
						"Structured data consumed by layoutSpec via json-render state bindings. For inferred tables prefer { items: [{ ...record fields... }] }. Bare record arrays are accepted and normalized to { rows: [...] }. Scalar-only objects infer stats or a summary instead of a table.",
					examples: [
						{ items: [{ name: "Alpha", value: 42 }] },
						[{ name: "Alpha", value: 42 }],
					],
				},
				summary: { type: "string" },
				visualKind: {
					type: "string",
					enum: [
						"auto",
						"table",
						"summary",
						"comparison",
						"timeline",
						"stats",
						"details",
						"chart",
						"timeSeries",
						"categoricalCounts",
						"rankedMetrics",
					],
					description:
						"Optional layout hint. Defaults to auto: comparison, chart, timeline, stats, table, or summary from data shape.",
				},
			},
			required: ["data"],
		},
	},
	create_mcp_app: {
		name: "Create Generated MCP App",
		description:
			"Create a transient free-form HTML/CSS MCP App resource from this Code Mode result. Use only when json-render cannot express the visual. The host renders the generated document in a nested sandbox with scripts and external capabilities disabled. Style it with the documented host semantic CSS variables so it follows light and dark themes; include a meaningful structured fallback.",
		parameters: {
			type: "object",
			properties: {
				title: { type: "string" },
				html: {
					type: "string",
					description:
						"Self-contained semantic HTML fragment with inline CSS. Maximum 4,000 characters. Use host theme variables such as var(--background) and var(--foreground). Do not depend on scripts, remote assets, form submissions, or navigation.",
				},
				interactive: {
					type: "boolean",
					description:
						"Opt into a local HTML/CSS preview using native controls and CSS state.",
				},
				summary: {
					type: "string",
					description:
						"Meaningful plain-text fallback that remains useful if the MCP App cannot mount.",
				},
				data: { type: "object" },
				appSlug: { type: "string" },
				appName: { type: "string" },
				appId: { type: "string" },
				logoUrl: { type: "string" },
			},
			required: ["title", "html", "summary"],
		},
	},
	create_health_sweep: {
		name: "Create Health Sweep",
		description:
			"Create a compact json-render health sweep from multiple provider/tool checks. Use after probing requested namespaces such as Notion, PromptWatch, Todoist, Cloudflare, Nosana, or Gmail. Return the result directly so Tedix OS renders one summary instead of many raw tool blocks.",
		parameters: {
			type: "object",
			properties: {
				title: { type: "string" },
				appSlug: {
					type: "string",
					description:
						"App slug used for theming and resource URI. Defaults to tedix-unified.",
				},
				appName: { type: "string" },
				checks: {
					type: "array",
					description:
						"One row per provider/tool probe. Keep summaries short and put raw details in error only when needed.",
					items: {
						type: "object",
						properties: {
							namespace: { type: "string" },
							provider: { type: "string" },
							tool: { type: "string" },
							label: { type: "string" },
							status: { type: "string" },
							summary: { type: "string" },
							error: { type: "string" },
							latencyMs: { type: "number" },
						},
						required: ["status"],
					},
				},
				summary: { type: "string" },
			},
			required: ["checks"],
		},
	},
	validate_layout: {
		name: "Validate Layout",
		description:
			"Validate and auto-fix a json-render layoutSpec before creating a visual view.",
		parameters: {
			type: "object",
			properties: {
				layoutSpec: {
					type: "object",
					description: "json-render layout spec with root and elements.",
				},
				data: {
					type: "object",
					description:
						"Optional runtime state for repeat validation; use { rows } for a bare record array.",
				},
			},
			required: ["layoutSpec"],
		},
	},
} satisfies Record<
	string,
	{
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	}
>;

export function buildUiProvider(serverCtx: ServerContext) {
	return {
		name: UI_NAMESPACE,
		tools: {
			get_catalog: {
				description: UI_CATALOG_TOOLS.get_catalog.description,
				execute: async (input: unknown) => codeModeUiCatalog(input),
			},
			create_view: {
				description: UI_CATALOG_TOOLS.create_view.description,
				execute: async (input: unknown) =>
					createCodeModeUiView(serverCtx, normalizeUiViewInput(input)),
			},
			create_mcp_app: {
				description: UI_CATALOG_TOOLS.create_mcp_app.description,
				execute: async (input: unknown) =>
					createCodeModeMcpApp(serverCtx, normalizeUiMcpAppInput(input)),
			},
			create_health_sweep: {
				description: UI_CATALOG_TOOLS.create_health_sweep.description,
				execute: async (input: unknown) =>
					createCodeModeHealthSweep(
						serverCtx,
						normalizeUiHealthSweepInput(input),
					),
			},
			validate_layout: {
				description: UI_CATALOG_TOOLS.validate_layout.description,
				execute: async (input: unknown) => {
					const args = asRecord(input) ?? {};
					return normalizeGeneratedReplySpec(
						args.layoutSpec,
						asRecord(args.data) ?? undefined,
					);
				},
			},
		},
		types: UI_PROVIDER_TYPES,
	} satisfies ToolProvider;
}
