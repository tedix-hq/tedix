import { Plus } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { ListSkeleton } from "@/components/list-skeleton";
import { SectionEyebrow } from "@/components/section-eyebrow";
import { WorkspaceSkillLinkDialog } from "@/components/workspace-skill-link-dialog";
import { workspaceSchedulesQueryOptions } from "@/lib/query-options/workspaces";
import { WorkspaceScheduleRow } from "./workspace-schedule-row";

/**
 * "Skills and schedules" in a workspace's Resources: every skill linked to
 * this workspace, the tedi that runs it, when it runs, how the last run went
 * and when the next one is. People link and unlink skills here; a link never
 * changes the skill or its schedule.
 */
export function WorkspaceSchedules({ workspaceId }: { workspaceId: string }) {
	const query = useQuery(workspaceSchedulesQueryOptions(workspaceId));
	const [linking, setLinking] = useState(false);
	const items = query.data?.items ?? [];
	return (
		<section
			aria-label="Skills and schedules"
			className="canvas-resource-section canvas-resource-schedules"
		>
			<SectionEyebrow
				title="Skills and schedules"
				count={query.data ? items.length : undefined}
				variant="console"
				actions={
					<Button
						size="sm"
						variant="secondary"
						icon={<Plus aria-hidden size={14} />}
						onClick={() => setLinking(true)}
					>
						Link skill
					</Button>
				}
			/>
			{query.isPending && <ListSkeleton rows={1} rowClassName="h-20" />}
			{query.isError && (
				<LoadError
					title="Skills and schedules could not be loaded"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isFetching}
				/>
			)}
			{query.data && items.length === 0 && (
				<Empty
					appearance="quiet"
					title="No skills run this workspace yet"
					description="Link the skills that fill it, and they show here with their schedule and last run."
				/>
			)}
			{items.length > 0 && (
				<ul className="m-0 grid list-none gap-3 p-0">
					{items.map((schedule) => (
						<li key={schedule.resourceId} className="min-w-0">
							<WorkspaceScheduleRow
								schedule={schedule}
								workspaceId={workspaceId}
							/>
						</li>
					))}
				</ul>
			)}
			{linking && (
				<WorkspaceSkillLinkDialog
					open
					onOpenChange={setLinking}
					workspaceId={workspaceId}
					linkedSkillIds={items.map((item) => item.skillId)}
				/>
			)}
		</section>
	);
}
