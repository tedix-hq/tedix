import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { OperationPicker } from "@/components/operation-picker";
import { WorkReadFailure } from "@/components/work-surface-primitives";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { projectDetailQueryOptions } from "@/lib/query-options/projects";
import { goalListQueryOptions } from "@/lib/query-options/work";
import { useCanManageTedis } from "@/lib/tedi-permissions";

/** Saving here changes the project, independently of the surrounding task form. */
export function ProjectGoalField({
	projectId,
	disabled,
	canChangeLinkedGoal = false,
}: {
	projectId: string;
	disabled?: boolean;
	canChangeLinkedGoal?: boolean;
}) {
	const project = useQuery(projectDetailQueryOptions(projectId));
	const canManage = useCanManageTedis();
	const [editing, setEditing] = useState(false);
	const [selection, setSelection] = useState<string | null>();
	const goals = useInfiniteQuery({
		...goalListQueryOptions(),
		enabled: editing,
	});
	useLoadRemainingPages({
		...goals,
		hasNextPage: editing && goals.hasNextPage,
	});
	const client = useQueryClient();
	const save = useMutation({
		...osQuery.projects.update.mutationOptions(),
		onSuccess: async () => {
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.projects() }),
				client.invalidateQueries({ queryKey: osQuery.workItems.key() }),
			]);
			setEditing(false);
			setSelection(undefined);
		},
	});
	if (project.isPending)
		return (
			<Text role="caption" tone="secondary">
				Loading project goal…
			</Text>
		);
	if (!project.data)
		return (
			<WorkReadFailure
				title="Project goal unavailable"
				error={project.error}
				onRetry={project.refetch}
				retrying={project.isFetching}
			/>
		);

	const { objective, objectiveId, name } = project.data;
	const available = goals.data?.pages.flatMap((page) => page.data) ?? [];
	const options = [
		...(objectiveId ? [{ value: "none", label: "No goal" }] : []),
		...available
			.filter((goal) => goal.status === "active" || goal.id === objectiveId)
			.map((goal) => ({ value: goal.id, label: goal.title })),
	];
	return (
		<div className="grid min-w-0 gap-2">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<Text role="label" className="min-w-0 wrap-anywhere">
					Project goal:{" "}
					{objective?.title ?? (objectiveId ? "Unavailable" : "No goal yet")}
				</Text>
				{canManage && !editing && (!objectiveId || canChangeLinkedGoal) && (
					<Button
						type="button"
						size="sm"
						variant="outline"
						disabled={disabled}
						onClick={() => {
							save.reset();
							setEditing(true);
						}}
					>
						{objectiveId ? "Change project goal" : "Link project to a goal"}
					</Button>
				)}
			</div>
			{editing && (
				<>
					<Text role="caption" tone="secondary" className="wrap-anywhere">
						This saves the goal for {name} right away. Tasks inherit the goal
						unless they already have a separate purpose.
					</Text>
					<div className="flex min-w-0 flex-wrap items-center gap-2">
						<OperationPicker
							label="Choose a goal"
							options={options}
							status={
								goals.isError
									? "error"
									: goals.isPending || goals.isFetchingNextPage
										? "loading"
										: "ready"
							}
							onRetry={() => void goals.refetch()}
							value={
								selection === null ? "none" : (selection ?? objectiveId ?? "")
							}
							selectedLabel={
								selection === undefined ? objective?.title : undefined
							}
							onSelect={(id) => setSelection(id === "none" ? null : id)}
						/>
						<Button
							type="button"
							size="sm"
							loading={save.isPending}
							disabled={
								disabled ||
								save.isPending ||
								selection === undefined ||
								selection === objectiveId
							}
							onClick={() => {
								if (selection !== undefined && !save.isPending)
									save.mutate({ id: projectId, objectiveId: selection });
							}}
						>
							Save project goal
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={save.isPending}
							onClick={() => {
								setEditing(false);
								setSelection(undefined);
							}}
						>
							Cancel
						</Button>
					</div>
					{save.isError && (
						<Text role="caption" tone="error" as="p" aria-live="polite">
							{errorMessage(
								save.error,
								"Could not save the project goal. Try again.",
							)}
						</Text>
					)}
				</>
			)}
		</div>
	);
}
