export const BINDING_NAMES = [
	"outputs",
	"documents",
	"sheets",
	"presentations",
	"apps",
	"blueprints",
	"sites",
	"sharing",
	"resources",
	"workspaces",
	"accounts",
	"connections",
	"work",
	"views",
	"web",
	"machine",
	"memory",
	"organization",
	"diagnostics",
	"usage",
	"person",
	"settings",
	"team",
	"tedi",
	"chat",
] as const;

/** The chosen folder; only a chat in "Tedix on this Mac" has and hears of it. */
export const FOLDER_BINDING = "folder";

export type BindingName =
	| (typeof BINDING_NAMES)[number]
	| typeof FOLDER_BINDING;
