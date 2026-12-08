import type {
	ComputersConfig,
	ComputersSection,
} from "@tedix/api-contract/schemas/os-session-apps";
import { useState } from "react";
import { ComputerLimitsPage } from "@/components/computer-limits-page";
import { ComputersPage } from "@/components/computers-page";
import { KumoTabs } from "@/components/kumo/tabs";

export type ComputersView = {
	section: ComputersSection;
	fullOnly?: boolean;
	resourceKey?: string;
};

/** The sidebar page keeps the section and filter in its address. */
export interface ComputersNavigation extends ComputersView {
	onChange: (view: Omit<ComputersView, "resourceKey">) => void;
}

const SECTION_LABELS: Record<ComputersSection, string> = {
	computers: "Computers",
	limits: "Limits",
};

/**
 * The built-in Computers app: the computers agents run on, then the shared
 * limits they wait for. Without navigation (inside a workspace) the chosen
 * section and filter stay in the app.
 */
export function ComputersApp({
	config,
	navigation,
}: {
	config: ComputersConfig;
	navigation?: ComputersNavigation;
}) {
	const sections = config.sections ?? ["computers", "limits"];
	const [local, setLocal] = useState<ComputersView>({
		section: sections[0]!,
	});
	const view = navigation ?? local;
	const section = sections.includes(view.section) ? view.section : sections[0]!;
	const change = (next: Omit<ComputersView, "resourceKey">) => {
		if (navigation) navigation.onChange(next);
		else setLocal(next);
	};
	return (
		<div className="grid min-w-0 gap-4">
			{sections.length > 1 ? (
				<KumoTabs
					aria-label="Computers sections"
					variant="underline"
					value={section}
					onValueChange={(value) =>
						change({ section: value as ComputersSection })
					}
					tabs={sections.map((value) => ({
						value,
						label: SECTION_LABELS[value],
					}))}
				/>
			) : null}
			{section === "limits" ? (
				<ComputerLimitsPage
					resourceKey={view.resourceKey}
					fullOnly={view.fullOnly === true}
					onFullOnlyChange={(fullOnly) =>
						change({ section: "limits", fullOnly: fullOnly || undefined })
					}
				/>
			) : (
				<ComputersPage />
			)}
		</div>
	);
}
