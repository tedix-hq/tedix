import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { Button } from "@/components/kumo/button";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { DecisionDeckApp } from "./decision-deck-app";
import { AreaDecisions } from "./work-dashboard-area-decisions";
import { REFRESH_MS } from "./work-dashboard-shared";

export function NeedsYou({
	organizationScope,
	projectId,
	workspaceId,
	area,
	setArea,
}: {
	organizationScope: boolean;
	projectId: string | undefined;
	workspaceId?: string;
	area: string | undefined;
	setArea: (area: string | undefined) => void;
}) {
	return (
		<section aria-labelledby="dash-needs-you" className="grid gap-2">
			<SectionTitle id="dash-needs-you">Needs you</SectionTitle>
			<Text tone="secondary" role="caption">
				Decisions only a person can make. Answer them here. These are not
				filtered by agent.
			</Text>
			{organizationScope && (
				<AreaDecisions
					refreshMs={REFRESH_MS}
					selected={area}
					onSelect={setArea}
				/>
			)}
			{area && (
				<Text tone="secondary" role="caption">
					Showing one area's decisions.{" "}
					<Button
						type="button"
						variant="link"
						size="xs"
						onClick={() => setArea(undefined)}
					>
						Show all areas
					</Button>
				</Text>
			)}
			<DecisionDeckApp
				key={area ?? "all"}
				workspaceId={workspaceId}
				refreshMs={REFRESH_MS}
				config={DecisionDeckConfigSchema.parse({
					version: 1,
					projectId: area ?? projectId,
					cardLayout: "compact",
					gamification: false,
					limit: 20,
				})}
			/>
		</section>
	);
}
