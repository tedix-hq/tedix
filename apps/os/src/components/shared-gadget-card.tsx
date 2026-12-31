import { useShareCopy } from "@/components/guest-app-copy";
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
	const { t } = useShareCopy();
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
					{gadget.description ?? t("share_shared_app")}
				</Text>
			</CardHeader>
			<CardContent className="grid gap-3">
				{gadget.revision && (
					<Badge variant="secondary">
						{t("share_version", { number: gadget.revision.revision })}
					</Badge>
				)}
				{widgetTarget ? (
					<WidgetFrame
						appSlug={widgetTarget.appSlug}
						resourceUri={widgetTarget.resourceUri}
						title={gadget.name}
					/>
				) : (
					<Alert variant="warning">
						<AlertTitle>{t("share_app_no_screen")}</AlertTitle>
						<AlertDescription>{t("share_app_no_screen_hint")}</AlertDescription>
					</Alert>
				)}
				{role === "build" && manifest && (
					<Collapsible>
						<CollapsibleDefaultTrigger className="group/disclosure">
							{t("share_builder_details")}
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
