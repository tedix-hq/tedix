import type {
	ComputersConfig,
	ComputersSection,
} from "@tedix/api-contract/schemas/os-session-apps";
import { useState } from "react";
import { ComputerLimitsPage } from "@/components/computer-limits-page";
import { ComputersPage } from "@/components/computers-page";
import {
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { KumoTabs } from "@/components/kumo/tabs";
import { useDocumentTitle } from "@/lib/use-document-title";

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
 * limits they wait for. On its sidebar page it carries the page heading and
 * keeps the section in the address; inside a workspace the chosen section
 * and filter stay in the app.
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
			{navigation ? <ComputersHeading section={section} /> : null}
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

function ComputersHeading({ section }: { section: ComputersSection }) {
	useDocumentTitle(section === "limits" ? "Limits · Computers" : "Computers");
	return (
		<PageHeader>
			<PageHeading>
				<PageTitle>Computers</PageTitle>
				<PageDescription>
					The computers your agents run on, what each agent is doing, and how
					much of each plan is left.
				</PageDescription>
			</PageHeading>
		</PageHeader>
	);
}
