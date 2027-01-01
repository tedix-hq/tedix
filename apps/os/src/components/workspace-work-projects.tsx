import { errorMessage } from "../lib/orpc-error";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { ConfirmDialog } from "./confirm-dialog";
import { WorkspaceListRow } from "./workspace-list-row";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogDescription,
} from "@/components/kumo/dialog";
import { Collection } from "@/components/kumo/page";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import {
	projectDetailQueryOptions,
	projectListQueryOptions,
} from "@/lib/query-options/projects";
import { workspaceWorkProjectsQueryOptions } from "@/lib/query-options/workspaces";
import { osQuery } from "@/lib/os-query-options";

const LINKED_PROJECT_FALLBACK_LIMIT = 20;

export function useWorkspaceWorkProjects(workspaceId: string) {
	const links = useQuery(workspaceWorkProjectsQueryOptions(workspaceId));
	const projects = useQuery(projectListQueryOptions(100));
	const [manage, setManage] = useState(false);
	const [projectSearch, setProjectSearch] = useState("");
	const [projectOffset, setProjectOffset] = useState(0);
	const projectResults = useQuery({
		...projectListQueryOptions(100, {
			...(projectSearch.trim() ? { search: projectSearch.trim() } : {}),
			...(projectOffset ? { offset: projectOffset } : {}),
		}),
		enabled: manage,
	});
	const linked = links.data?.items ?? [];
	const fallbackLinks = projects.isPending ? [] : linked;
	const linkedProjectQueries = useQueries({
		queries: fallbackLinks
			.filter(
				(link) =>
					!projects.data?.data.some((project) => project.id === link.projectId),
			)
			.slice(0, LINKED_PROJECT_FALLBACK_LIMIT)
			.map((link) => projectDetailQueryOptions(link.projectId)),
	});
	const knownProjects = [
		...(projects.data?.data ?? []),
		...(projectResults.data?.data ?? []),
		...linkedProjectQueries.flatMap((query) =>
			query.data ? [query.data] : [],
		),
	];
	const projectName = (id: string | null) =>
		id === null
			? "This workspace"
			: (knownProjects.find((project) => project.id === id)?.name ??
				"Linked project");
	const managerProjects = [
		...(projectResults.data?.data ?? []),
		...(projectSearch.trim() || projectOffset ? [] : linked)
			.filter(
				(link) =>
					!projectResults.data?.data.some(
						(project) => project.id === link.projectId,
					),
			)
			.map(
				(link) =>
					knownProjects.find((project) => project.id === link.projectId) ?? {
						id: link.projectId,
						name: "Linked project",
						key: "Details unavailable",
					},
			),
	].sort(
		(a, b) =>
			Number(linked.some((link) => link.projectId === b.id)) -
			Number(linked.some((link) => link.projectId === a.id)),
	);

	return {
		links,
		linked,
		projectName,
		managerProjects,
		manage,
		setManage,
		projectSearch,
		setProjectSearch,
		projectOffset,
		setProjectOffset,
		projectResults,
	};
}

export function WorkspaceWorkProjectManager({
	workspaceId,
	projects,
	projectWorkTotal,
}: {
	workspaceId: string;
	projects: ReturnType<typeof useWorkspaceWorkProjects>;
	projectWorkTotal: (id: string) => number | undefined;
}) {
	const {
		links,
		linked,
		managerProjects,
		manage,
		setManage,
		projectSearch,
		setProjectSearch,
		projectOffset,
		setProjectOffset,
		projectResults,
	} = projects;
	const queryClient = useQueryClient();
	const [removing, setRemoving] = useState<{ id: string; name: string } | null>(
		null,
	);
	const refreshLinks = () =>
		queryClient.invalidateQueries({
			queryKey: osQuery.osWorkspaces.work.key(),
		});
	const reconcileLink = async ({
		link,
	}: Awaited<ReturnType<typeof osApi.osWorkspaces.work.attachProject>>) => {
		const queryKey = workspaceWorkProjectsQueryOptions(workspaceId).queryKey;
		await queryClient.cancelQueries({ queryKey, exact: true });
		queryClient.setQueryData(queryKey, (current: typeof links.data) => ({
			truncated: current?.truncated ?? false,
			items: [
				...(current?.items ?? []).filter(
					(entry) => entry.projectId !== link.projectId,
				),
				...(link.status === "active" ? [link] : []),
			],
		}));
		await refreshLinks();
	};
	const attach = useMutation({
		mutationFn: (id: string) =>
			osApi.osWorkspaces.work.attachProject({ workspaceId, projectId: id }),
		onSuccess: reconcileLink,
		onError: () => {
			void refreshLinks();
		},
	});
	const remove = useMutation({
		mutationFn: (id: string) => {
			const link = linked.find((entry) => entry.projectId === id);
			if (!link) throw new Error("Project is no longer linked");
			return osApi.osWorkspaces.work.removeProject({
				workspaceId,
				projectId: id,
				expectedUpdatedAt: link.updatedAt,
			});
		},
		onSuccess: async (result) => {
			setRemoving(null);
			await reconcileLink(result);
		},
		onError: () => {
			void refreshLinks();
		},
	});
	const removingTotal = removing ? projectWorkTotal(removing.id) : undefined;

	return (
		<>
			<Dialog open={manage} onOpenChange={setManage}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Manage projects</DialogTitle>
						<DialogDescription>
							Link projects to see their work in this workspace.
						</DialogDescription>
					</DialogHeader>
					<Input
						aria-label="Search projects"
						placeholder="Search projects…"
						value={projectSearch}
						maxLength={200}
						onChange={(event) => {
							setProjectSearch(event.target.value);
							setProjectOffset(0);
						}}
					/>
					{projectResults.isError ? (
						<LoadError
							error={projectResults.error}
							onRetry={() => void projectResults.refetch()}
							retrying={projectResults.isFetching}
							title="Projects could not be loaded"
						/>
					) : null}
					{attach.isError ? (
						<Text tone="error">
							{errorMessage(
								attach.error,
								"The project could not be attached. Try again.",
							)}
						</Text>
					) : null}
					{projectResults.isPending ? (
						<LoadingArea
							className="h-16"
							size="base"
							label="Loading projects"
						/>
					) : !projectResults.isError && !managerProjects.length ? (
						<Text tone="secondary">
							{projectSearch.trim()
								? "No projects match your search."
								: "No projects yet. Create a project on the Work board to link it here."}
						</Text>
					) : null}
					<Collection appearance="inline" className="max-h-80 overflow-y-auto">
						{managerProjects.map((project) => {
							const isLinked = linked.some(
								(link) => link.projectId === project.id,
							);
							return (
								<WorkspaceListRow key={project.id}>
									<div className="min-w-0 flex-1">
										<Text weight="medium">{project.name}</Text>
										<Text role="label" tone="secondary">
											{project.key}
										</Text>
									</div>
									<Button
										size="sm"
										variant={isLinked ? "ghost" : "secondary"}
										disabled={attach.isPending || remove.isPending}
										aria-label={`${isLinked ? "Remove" : "Link"} ${project.name}`}
										onClick={() => {
											if (!isLinked) return attach.mutate(project.id);
											remove.reset();
											setRemoving({ id: project.id, name: project.name });
										}}
									>
										{isLinked ? "Remove" : "Link"}
									</Button>
								</WorkspaceListRow>
							);
						})}
					</Collection>
					{projectOffset || projectResults.data?.pagination.hasMore ? (
						<DialogFooter>
							<Button
								variant="secondary"
								disabled={!projectOffset || projectResults.isFetching}
								onClick={() =>
									setProjectOffset((offset) => Math.max(0, offset - 100))
								}
							>
								Previous projects
							</Button>
							<Button
								variant="secondary"
								disabled={
									!projectResults.data?.pagination.hasMore ||
									projectResults.isFetching
								}
								onClick={() => setProjectOffset((offset) => offset + 100)}
							>
								Next projects
							</Button>
						</DialogFooter>
					) : null}
				</DialogContent>
			</Dialog>
			<ConfirmDialog
				open={removing !== null}
				onOpenChange={(open) => !open && setRemoving(null)}
				title={`Remove ${removing?.name ?? "this project"} from this workspace?`}
				description={
					removingTotal === undefined
						? "Its tasks will stop showing in this workspace. The project and its tasks are not changed, and you can link it again."
						: `${removingTotal} ${removingTotal === 1 ? "task" : "tasks"} will leave the Work list. Any archived tasks will also disappear from this workspace. The project and its tasks are not changed, and you can link it again.`
				}
				confirmLabel="Remove from workspace"
				pendingLabel="Removing…"
				retryLabel="Try again"
				cancelLabel="Keep linked"
				destructive
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => removing && remove.mutate(removing.id)}
			/>
		</>
	);
}
