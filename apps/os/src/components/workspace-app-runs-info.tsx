import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import {
	AGENTS_ENTRY,
	OFFICE_ENTRY,
} from "@tedix/api-contract/schemas/os-session-apps";
import { cardReviewConfigFromManifest } from "@tedix/api-contract/utils/card-review-manifest";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";

export function WorkspaceAppRunsInfo({
	manifest,
	onShowResources,
}: {
	manifest: OsGadgetManifest;
	onShowResources?: () => void;
}) {
	const attention = manifest.entry.trim() === "tedix:app/attention";
	const cards = cardReviewConfigFromManifest(manifest).kind !== "none";
	const sessions = [OFFICE_ENTRY, AGENTS_ENTRY].includes(manifest.entry.trim());
	return (
		<Card size="sm">
			<CardContent className="grid gap-3">
				<Text as="h3" weight="medium">
					{sessions
						? "Activity comes from your sessions"
						: attention
							? "Activity comes from your workspace"
							: cards
								? "Cards come from scheduled skills"
								: "Activity comes from linked Work"}
				</Text>
				<Text>
					{sessions
						? "Open App to see live activity, replies and delegation results."
						: attention
							? "Open App to see local sessions and cloud work in this workspace, with their latest progress."
							: cards
								? "Card review opens saved card sheets. To check when new cards were produced, open Files and choose See runs on a scheduled skill."
								: "Open App to see activity. Each item keeps its history with its originating Work."}
				</Text>
				<Button variant="outline" onClick={onShowResources}>
					Open Files
				</Button>
			</CardContent>
		</Card>
	);
}
