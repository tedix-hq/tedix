/** Which section of the activity panel is open. */
export type ActivityTab =
	| "review"
	| "unread"
	| "auto"
	| "history"
	| "workspace";

/** Inside a workspace: what belongs to it, or the whole organization. */
export type ActivityScope = "workspace" | "everywhere";

export function activityScopes(): readonly {
	value: ActivityScope;
	label: string;
}[] {
	return [
		{
			value: "workspace",
			label: germanCopy("This workspace", "Dieser Arbeitsbereich"),
		},
		{ value: "everywhere", label: germanCopy("Everywhere", "Überall") },
	];
}
import { germanCopy } from "@/shared/os-copy-de";
