import * as z from "zod";

export const catalogActions = {
	open_url: {
		params: z.object({
			url: z.string().describe("URL to open"),
		}),
		description:
			"Open a URL in a new tab. Prefer open_external for proper host integration.",
	},
	open_external: {
		params: z.object({
			url: z.string().describe("URL to open via host bridge"),
		}),
		description:
			"Open a URL via the host bridge (MCP Apps openLink) with UTM tracking. Preferred over open_url.",
	},
	follow_up: {
		params: z.object({
			query: z.string().describe("Follow-up query text"),
		}),
		description:
			"Send a follow-up message to the AI assistant via the host bridge.",
	},
	request_modal: {
		params: z.object({
			title: z.string().optional().describe("Modal title"),
			item: z
				.record(z.string(), z.unknown())
				.optional()
				.describe("Item data to display in the modal"),
			anchor: z
				.object({
					top: z.number().optional(),
					left: z.number().optional(),
					width: z.number().optional(),
					height: z.number().optional(),
				})
				.optional()
				.describe(
					"Position anchor for the modal relative to the triggering element",
				),
		}),
		description:
			"Request a modal overlay from the host to show item detail or custom content.",
	},
	request_display_mode: {
		params: z.object({
			mode: z
				.enum(["inline", "fullscreen", "pip"])
				.describe("Requested display mode"),
		}),
		description:
			"Request a display mode change from the host (inline, fullscreen, pip).",
	},
	call_tool: {
		params: z.object({
			tool: z.string().describe("MCP tool name to call via the host bridge"),
			toolPrefix: z
				.string()
				.nullable()
				.optional()
				.describe(
					"Server-supplied sibling tool namespace prefix from /ui/toolPrefix",
				),
			textPath: z
				.string()
				.nullable()
				.optional()
				.describe("State path of required user input"),
			textArgumentPath: z
				.string()
				.nullable()
				.optional()
				.describe("Argument path receiving required user input"),
			statusPath: z
				.string()
				.nullable()
				.optional()
				.describe(
					"State path for optimistic saving and saved status; rollback on error; prevents duplicate calls",
				),
			arguments: z
				.record(z.string(), z.unknown())
				.optional()
				.describe("Arguments passed to the tool"),
		}),
		description:
			"Host-mediated MCP tool call. The host authorizes the named tool; outside an MCP Apps host this is a warned no-op.",
	},
	refine_search: {
		params: z.object({
			query: z.string().describe("New search query"),
			tool: z
				.string()
				.optional()
				.describe("MCP tool name to call (defaults to search_listings)"),
		}),
		description: "Trigger a new MCP tool call to refine search results.",
	},
	filter: {
		params: z.object({
			field: z.string().describe("Field to filter on"),
			value: z.string().describe("Filter value"),
			mode: z
				.enum(["includes", "eq"])
				.optional()
				.describe("Filter mode; defaults to substring match"),
			statePath: z
				.string()
				.optional()
				.describe("Target state array path to replace; defaults to /items"),
			sourceStatePath: z
				.string()
				.optional()
				.describe(
					"Source state array path to filter from; defaults to /allItems when present",
				),
			queryStatePath: z
				.string()
				.optional()
				.describe(
					"Optional state path to mirror the current filter query into",
				),
		}),
		description:
			"Apply a data filter and write filtered rows back into widget state",
	},
	sort: {
		params: z.object({
			field: z.string().describe("Field to sort by"),
			direction: z.enum(["asc", "desc"]).describe("Sort direction"),
			statePath: z
				.string()
				.optional()
				.describe("Target state array path to replace; defaults to /items"),
			sourceStatePath: z
				.string()
				.optional()
				.describe(
					"Source state array path to sort from; defaults to the target path",
				),
		}),
		description:
			"Sort data by field and write the reordered rows back into widget state",
	},
	selectItem: {
		params: z.object({
			index: z
				.number()
				.describe(
					"Index of the item in the source array (use { $index: true } inside repeat)",
				),
			sourcePath: z
				.string()
				.optional()
				.describe("State path to the source array; defaults to /items"),
			targetPath: z
				.string()
				.optional()
				.describe(
					"State path to write the selected item to; defaults to /selectedItem",
				),
		}),
		description:
			"Copy an item from a state array into a target state path by index. Use inside repeat elements with { $index: true } to select the current item.",
	},
};
