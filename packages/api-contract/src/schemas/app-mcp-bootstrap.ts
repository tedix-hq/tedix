import * as z from "zod";

const BootstrapViewSchema = z.strictObject({
	id: z
		.string()
		.regex(/^[a-z][a-z0-9_-]*$/)
		.max(80),
	label: z.string().min(1).max(80),
	tool: z
		.string()
		.regex(/^[a-z][a-z0-9_]*$/)
		.max(100),
});

/** A bootstrap sidebar contains view references, never cached member data. */
export const SidebarAppSchema = z
	.strictObject({
		title: z.string().min(1).max(80),
		tabs: z.array(BootstrapViewSchema).min(1).max(10),
	})
	.refine(
		(value) =>
			new Set(value.tabs.map((tab) => tab.id)).size === value.tabs.length,
		{
			message: "Sidebar tab IDs must be unique",
		},
	);

export const BootstrapInfoSchema = z
	.strictObject({
		toolId: z.enum(["get_info", "get_connection_info"]).default("get_info"),
		title: z.string().min(1).max(80).optional(),
		description: z.string().min(1).max(600).optional(),
		responseMode: z.enum(["server", "connection"]).default("server"),
		views: z.array(BootstrapViewSchema).max(10).default([]),
	})
	.refine(
		(value) =>
			new Set(value.views.map((view) => view.id)).size === value.views.length,
		{ message: "Bootstrap view IDs must be unique" },
	);
