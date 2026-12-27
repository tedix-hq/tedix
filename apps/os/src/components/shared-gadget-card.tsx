import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsShareRole } from "@tedix/api-contract/schemas/os-share-links";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { CodeBlock } from "@/components/kumo/code";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { WidgetFrame } from "@/components/widget-frame";
import { gadgetWidgetTargetFromManifest } from "@/lib/gadget-widget-target";

export type SharedGadget = {
	id: string;
	name: string;
	description: string | null;
	revision: null | {
		id: string;
		revision: number;
		manifest: Partial<OsGadgetManifest>;
	};
};

export function SharedGadgetCard({
	gadget,
	role,
}: {
	gadget: SharedGadget;
	role: OsShareRole;
}) {
	const manifest = gadget.revision?.manifest;
	const widgetTarget = gadgetWidgetTargetFromManifest(
		manifest?.entry
			? ({
					entry: manifest.entry,
					capabilities: manifest.capabilities ?? [],
					...(manifest.skillSlug ? { skillSlug: manifest.skillSlug } : {}),
					...(manifest.notes ? { notes: manifest.notes } : {}),
				} satisfies OsGadgetManifest)
			: null,
	);
	return (
		<Card>
			<CardHeader>
				<CardTitle>{gadget.name}</CardTitle>
				<Text as="p" role="body" tone="secondary" className="m-0">
					{gadget.description ?? "Shared app"}
				</Text>
			</CardHeader>
			<CardContent className="grid gap-3">
				{gadget.revision && (
					<Badge variant="secondary">Version {gadget.revision.revision}</Badge>
				)}
				{widgetTarget ? (
					<WidgetFrame
						appSlug={widgetTarget.appSlug}
						resourceUri={widgetTarget.resourceUri}
						title={gadget.name}
					/>
				) : (
					<Alert variant="warning">
						<AlertTitle>This app has nothing to show here</AlertTitle>
						<AlertDescription>
							This version does not include a screen that can open in Tedix.
						</AlertDescription>
					</Alert>
				)}
				{role === "build" && manifest && (
					<Collapsible>
						<CollapsibleDefaultTrigger className="group/disclosure">
							Setup details for builders
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							<CodeBlock
								className="max-h-72 overflow-auto"
								code={JSON.stringify(manifest, null, 2)}
								lang="json"
								showCopyButton
							/>
						</CollapsibleDefaultContent>
					</Collapsible>
				)}
			</CardContent>
		</Card>
	);
}
