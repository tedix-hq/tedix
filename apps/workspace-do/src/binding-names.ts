export const BINDING_NAMES = [
	"outputs",
	"documents",
	"sheets",
	"presentations",
	"apps",
	"resources",
	"accounts",
	"work",
	"views",
	"web",
	"machine",
	"memory",
	"organization",
	"usage",
	"person",
	"settings",
	"tedi",
	"chat",
] as const;

export type BindingName = (typeof BINDING_NAMES)[number];
