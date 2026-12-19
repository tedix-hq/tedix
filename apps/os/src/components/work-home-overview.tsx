import { SegmentedControl } from "@/components/kumo/segmented-control";
import { PageSection, PageToolbar } from "@/components/kumo/page";
import { PencilSimple, Pulse, SlidersHorizontal } from "@phosphor-icons/react";
import { ActivityFeedConfigSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { EMPTY_FEED_PREFERENCES } from "@tedix/api-contract/utils/activity-feed";
import { ActivityOwnerOverview } from "./activity-owner-overview";
import { ActivityRunningNow } from "./activity-running-now";
import { Button } from "./kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "./kumo/collapsible";
import { Text } from "./kumo/text";
import { WorkGraphHealth } from "./work-graph-health";
import { WorkHomeProjectPicker } from "./work-home-project-picker";
import { WorkHomeQueueSections } from "./work-home-queue-sections";
import { ShareUpdate, YourDiscussions } from "./work-home-share-update";
import { WorkLayoutRegion } from "./work-layout";
import { WorkOutcomePanels } from "./work-outcome-panels";
import { useOsPreferences } from "@/lib/use-os-preferences";
import { useState, type ReactNode } from "react";

const ORGANIZATION_ACTIVITY_CONFIG = ActivityFeedConfigSchema.parse({
	version: 1,
	scope: "organization",
	projects: [],
});

export function WorkHomeOverview({ children }: { children?: ReactNode }) {
	const { query, save } = useOsPreferences();
	const preferences = query.data?.preferences;
	const projects = preferences?.activityFeed?.projectIds ?? [];
	const following =
		projects.length > 0 && preferences?.activityOverviewScope !== "all";
	const [sharing, setSharing] = useState(false);
	const [posted, setPosted] = useState(false);
	const [pick, setPick] = useState(false);
	const [running, setRunning] = useState(false);
	const [details, setDetails] = useState(false);
	function choose(scope: "all" | "following", ids = projects) {
		if (!preferences || save.isPending) return;
		save.mutate({
			...preferences,
			activityOverviewScope: scope,
			activityFeed: {
				...(preferences.activityFeed ?? EMPTY_FEED_PREFERENCES),
				projectIds: ids,
			},
		});
	}
	return (
		<PageSection
			aria-label="Work overview"
			className="mx-auto grid w-full max-w-[44rem] gap-3 pb-6"
		>
			<WorkGraphHealth />
			<WorkOutcomePanels />
			<WorkLayoutRegion
				region="overview"
				slots={{
					toolbar: (
						<>
							<PageToolbar
								appearance="inline"
								className="activity-toolbar flex-row flex-wrap items-center justify-start gap-1 border-b border-kumo-line lg:flex-wrap lg:justify-start"
							>
								<SegmentedControl
									ariaLabel="Activity scope"
									disabled={!preferences || save.isPending}
									value={following ? "following" : "all"}
									onValueChange={(next) =>
										next === "all"
											? choose("all")
											: projects.length
												? choose("following")
												: setPick(true)
									}
									options={[
										{ value: "following", label: "Following" },
										{ value: "all", label: "All work" },
									]}
								/>
								<Button
									size="sm"
									variant="ghost"
									className="ms-auto"
									aria-label="Running now"
									title="Running now"
									aria-expanded={running}
									onClick={() => setRunning(!running)}
								>
									<Pulse aria-hidden className="size-5" />
									<span className="max-sm:sr-only">Running now</span>
								</Button>
								<Button
									size="sm"
									variant="ghost"
									aria-label="Choose projects"
									title="Choose projects"
									aria-expanded={pick}
									onClick={() => setPick(!pick)}
								>
									<SlidersHorizontal aria-hidden className="size-5" />
									<span className="sr-only">Choose projects</span>
								</Button>
								<Button
									size="sm"
									aria-label="Share an update"
									title="Share an update"
									aria-expanded={sharing}
									onClick={() => {
										setPosted(false);
										setSharing(!sharing);
									}}
								>
									<PencilSimple aria-hidden className="size-5" />
									<span className="max-sm:sr-only">Share an update</span>
								</Button>
							</PageToolbar>
							{sharing && (
								<ShareUpdate
									onPosted={() => {
										setPosted(true);
										setSharing(false);
									}}
								/>
							)}
							{posted && <p role="status">Update posted.</p>}
							{pick && (
								<WorkHomeProjectPicker
									projectIds={projects}
									disabled={!preferences || save.isPending}
									onChange={(ids) => choose("following", ids)}
								/>
							)}
							{save.isError && (
								<Text role="body">
									Could not save your Activity preference. Try again.
								</Text>
							)}
						</>
					),
					running: running && (
						<div>
							<ActivityOwnerOverview
								projectIds={following ? projects : undefined}
							/>

							<ActivityRunningNow
								config={ORGANIZATION_ACTIVITY_CONFIG}
								followedProjects={following ? projects : undefined}
							/>
							<Collapsible open={details} onOpenChange={setDetails}>
								<CollapsibleDefaultTrigger>
									Stuck and upcoming work
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									{details && <WorkHomeQueueSections />}
								</CollapsibleDefaultContent>
							</Collapsible>
						</div>
					),
					posts: (
						<>
							<YourDiscussions />
							<div
								aria-label="Recent activity"
								className="activity-posts min-w-0"
							>
								{children}
							</div>
						</>
					),
				}}
			/>
		</PageSection>
	);
}
