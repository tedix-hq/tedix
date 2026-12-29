import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SectionTitle } from "@/components/kumo/page";
import { toast } from "@/components/kumo/toast";
import { Text } from "@/components/kumo/text";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { osQuery } from "@/lib/os-query-options";
import { relativeTime } from "@/lib/time";

const STAGE: Record<string, string> = {
	queued: "Waiting to start",
	running: "Running",
	cancel_requested: "Cancelling",
};

/**
 * Running memory maintenance tasks. The list is admin-only on the server, so
 * other members see nothing here.
 */
export function MemoryMaintenanceTasks() {
	const queryClient = useQueryClient();
	const role = useOsOperationalContext().data?.authority.role;
	const tasks = useQuery({
		...osQuery.memoryGraph.graph.maintenanceTaskList.queryOptions({
			input: {},
		}),
		enabled: role === "owner" || role === "admin",
		refetchInterval: 5_000,
		retry: false,
	});
	const cancel = useMutation({
		...osQuery.memoryGraph.graph.maintenanceTaskCancel.mutationOptions(),
		onError: (error) =>
			toast.error("Could not cancel the task", {
				description: isAuthorizationError(error)
					? "Only an owner or admin can cancel maintenance."
					: errorMessage(error, "Try again in a moment."),
			}),
		onSuccess: async () => {
			toast.success("Cancel requested");
			await queryClient.invalidateQueries({
				queryKey: osQuery.memoryGraph.graph.maintenanceTaskList.key(),
			});
		},
	});
	if (!tasks.data || tasks.data.tasks.length === 0) return null;
	return (
		<section aria-label="Running memory maintenance" className="grid gap-3">
			<SectionTitle>Memory maintenance in progress</SectionTitle>
			<ul className="m-0 grid list-none gap-2 p-0">
				{tasks.data.tasks.map((task) => (
					<li
						key={task.id}
						className="flex flex-wrap items-center gap-3 border-b border-kumo-hairline pb-2"
					>
						<Badge>Graph refresh</Badge>
						<Text>{STAGE[task.status] ?? task.status}</Text>
						<Text role="caption" tone="secondary">
							{task.startedAt
								? `Started ${relativeTime(task.startedAt)}`
								: `Queued ${relativeTime(task.createdAt)}`}
							{` · updated ${relativeTime(task.lastUpdatedAt)}`}
						</Text>
						<Button
							variant="secondary"
							disabled={task.status === "cancel_requested" || cancel.isPending}
							onClick={() => cancel.mutate({ taskId: task.id })}
						>
							Cancel
						</Button>
					</li>
				))}
			</ul>
		</section>
	);
}
