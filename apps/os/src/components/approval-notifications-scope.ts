/** Which section of the activity panel is open. */
export type ActivityTab =
	| "review"
	| "unread"
	| "auto"
	| "history"
	| "workspace";

/** Inside a workspace: what belongs to it, or the whole organization. */
export type ActivityScope = "workspace" | "everywhere";

export const ACTIVITY_SCOPES: readonly {
	value: ActivityScope;
	label: string;
}[] = [
	{ value: "workspace", label: "This workspace" },
	{ value: "everywhere", label: "Everywhere" },
];
