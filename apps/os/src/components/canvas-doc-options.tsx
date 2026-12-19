import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { ReactNode } from "react";
import { Badge } from "@/components/kumo/badge";

export type GadgetView = "preview" | "source" | "drafts" | "runs";

/** A gadget with no revision yet seeds the smallest committable manifest. */
export const DEFAULT_GADGET_MANIFEST: OsGadgetManifest = {
	capabilities: [],
	entry: "main.tsx",
};

/**
 * The Code view starts with a generated README and manifest; runtime apps
 * append their revision's source files.
 */
export const APP_CODE_FILES = [
	{
		path: "README.md",
		hint: "What the app shows, how people use it, what it connects to and where its code lives. Generated from manifest.json.",
	},
	{
		path: "manifest.json",
		hint: "The app's settings, connections and notes.",
	},
] as const;

export const GADGET_VIEW_OPTIONS: readonly {
	value: GadgetView;
	label: ReactNode;
}[] = [
	{ value: "preview", label: "App" },
	{ value: "source", label: "Code" },
	{ value: "runs", label: "Runs" },
];

/** The view switcher, with a Drafts tab while a runtime app has drafts to review. */
export function gadgetViewOptionsFor(
	draftCount: number,
): typeof GADGET_VIEW_OPTIONS {
	if (draftCount === 0) return GADGET_VIEW_OPTIONS;
	return [
		...GADGET_VIEW_OPTIONS.slice(0, 2),
		{
			value: "drafts" as const,
			label: (
				<span className="inline-flex items-center gap-1.5">
					Drafts
					<Badge variant="info">{draftCount}</Badge>
				</span>
			),
		},
		...GADGET_VIEW_OPTIONS.slice(2),
	];
}
