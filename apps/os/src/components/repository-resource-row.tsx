import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { tediRosterQueryOptions } from "@/lib/query-options/tedis";
import { workspaceWorkProjectsQueryOptions } from "@/lib/query-options/workspaces";
import {
	repositoryIdentity,
	repoUrlFullName,
} from "./workspace-resource-labels";

export function RepositoryResourceRow({
	resource,
	openRepositoryAction,
}: {
	resource: OsWorkspaceResource;
	openRepositoryAction: (resource: OsWorkspaceResource) => void;
}) {
	return repositoryIdentity(resource) ? (
		<Button
			size="sm"
			variant="secondary"
			disabled={resource.availability?.status !== "available"}
			onClick={() => openRepositoryAction(resource)}
		>
			Start repository work
		</Button>
	) : null;
}

export function useRepositoryWork(workspaceId: string) {
	const navigate = useNavigate();
	const projectLinksQuery = useQuery(
		workspaceWorkProjectsQueryOptions(workspaceId),
	);
	const projectsQuery = useQuery(projectListQueryOptions(100));
	const tedisQuery = useQuery(
		tediRosterQueryOptions(100, { status: "active" }),
	);
	const [repositoryAction, setRepositoryAction] =
		useState<OsWorkspaceResource | null>(null);
	const [actionId, setActionId] = useState("");
	const [projectId, setProjectId] = useState("");
	const [tediId, setTediId] = useState("");
	const [task, setTask] = useState("");
	const [outcome, setOutcome] = useState("");
	const linkedProjectIds = new Set(
		projectLinksQuery.data?.items.map((link) => link.projectId) ?? [],
	);
	const linkedProjects =
		projectsQuery.data?.data.filter(
			(project) =>
				project.status === "active" && linkedProjectIds.has(project.id),
		) ?? [];
	const projectsPending =
		projectLinksQuery.isPending || projectsQuery.isPending;
	const projectsError = projectLinksQuery.error ?? projectsQuery.error;
	const projectsLoaded = projectLinksQuery.isSuccess && projectsQuery.isSuccess;
	const selectedIdentity = repositoryAction
		? repositoryIdentity(repositoryAction)
		: null;
	const eligibleTedis =
		tedisQuery.data?.data.filter((tedi) => {
			const repo = tedi.repoConfig;
			return (
				selectedIdentity &&
				tedi.status === "active" &&
				!tedi.retiredAt &&
				repo?.githubAppEnabled === true &&
				repo.githubRepositoryId === selectedIdentity.repositoryId &&
				repo.githubInstallationId === selectedIdentity.installationId &&
				repoUrlFullName(repo.repoUrl) === selectedIdentity.fullName
			);
		}) ?? [];
	const startRepositoryWork = useMutation({
		mutationFn: async () => {
			if (!repositoryAction || !projectId || !tediId || !task || !outcome) {
				throw new Error(
					"Choose a tedi and project, then enter the task and outcome.",
				);
			}
			return osApi.osWorkspaces.resources.startRepositoryWork({
				workspaceId,
				resourceId: repositoryAction.id,
				expectedUpdatedAt: repositoryAction.updatedAt,
				projectId,
				tediId,
				task,
				outcome,
				idempotencyKey: actionId,
			});
		},
		onSuccess: ({ conversationId, workItemId }) => {
			setRepositoryAction(null);
			setActionId("");
			setProjectId("");
			setTediId("");
			setTask("");
			setOutcome("");
			// The chat shows the run and its result; without one, the task does.
			void (conversationId
				? navigate({ to: "/chat", search: { conversation: conversationId } })
				: navigate({
						to: "/work/items/$workItemId",
						params: { workItemId },
					}));
		},
	});
	const openRepositoryAction = (resource: OsWorkspaceResource) => {
		setRepositoryAction(resource);
		setActionId(crypto.randomUUID());
		setProjectId(linkedProjects[0]?.id ?? "");
		setTediId("");
		setTask("");
		setOutcome("");
		startRepositoryWork.reset();
	};
	const repositoryWorkDialog = (
		<Dialog
			open={repositoryAction !== null}
			onOpenChange={(next) => {
				if (!next) setRepositoryAction(null);
			}}
		>
			<DialogContent size="base">
				<DialogHeader>
					<DialogTitle>Start repository work</DialogTitle>
					<DialogDescription>
						Choose a tedi and linked project to start work with access to this
						repository.
					</DialogDescription>
				</DialogHeader>
				<div className="grid gap-3">
					<div className="grid gap-1">
						<Label>Tedi</Label>
						{tedisQuery.isPending ? (
							<Skeleton aria-label="Loading tedis" className="h-9 w-full" />
						) : tedisQuery.isError ? (
							<LoadError
								title="Tedis couldn't be loaded"
								error={tedisQuery.error}
								onRetry={() => tedisQuery.refetch()}
								retrying={tedisQuery.isFetching}
							/>
						) : (
							<Select
								value={tediId}
								onValueChange={(value) => value && setTediId(value)}
							>
								<SelectTrigger aria-label="Repository work tedi">
									<SelectValue placeholder="Choose an eligible tedi" />
								</SelectTrigger>
								<SelectContent>
									{eligibleTedis.map((tedi) => (
										<SelectItem key={tedi.id} value={tedi.id}>
											{tedi.displayName ?? tedi.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						)}
					</div>
					<div className="grid gap-1">
						<Label>Project</Label>
						{projectsPending ? (
							<Skeleton aria-label="Loading projects" className="h-9 w-full" />
						) : projectsError ? (
							<LoadError
								title="Projects couldn't be loaded"
								error={projectsError}
								onRetry={() => {
									if (projectLinksQuery.isError)
										void projectLinksQuery.refetch();
									if (projectsQuery.isError) void projectsQuery.refetch();
								}}
								retrying={
									projectLinksQuery.isFetching || projectsQuery.isFetching
								}
							/>
						) : (
							<Select
								value={projectId}
								onValueChange={(value) => value && setProjectId(value)}
							>
								<SelectTrigger aria-label="Repository work project">
									<SelectValue placeholder="Choose a linked project" />
								</SelectTrigger>
								<SelectContent>
									{linkedProjects.map((project) => (
										<SelectItem key={project.id} value={project.id}>
											{project.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						)}
					</div>
					<Label className="grid gap-1">
						Task
						<Textarea
							aria-label="Repository work task"
							rows={3}
							maxLength={200}
							value={task}
							onChange={(event) => setTask(event.target.value)}
						/>
					</Label>
					<Label className="grid gap-1">
						Done when
						<Textarea
							aria-label="Repository work outcome"
							rows={3}
							maxLength={2000}
							value={outcome}
							onChange={(event) => setOutcome(event.target.value)}
						/>
					</Label>
					{tedisQuery.isSuccess && eligibleTedis.length === 0 ? (
						<Text role="body" tone="error">
							No active tedi has matching GitHub App authority for this exact
							repository and installation.
						</Text>
					) : null}
					{projectsLoaded && linkedProjects.length === 0 ? (
						<Text role="body" tone="error">
							Link an active Work project before starting repository work.
						</Text>
					) : null}
					{startRepositoryWork.isError ? (
						<Text role="body" tone="error">
							{errorMessage(
								startRepositoryWork.error,
								"Could not create and start repository work.",
							)}
						</Text>
					) : null}
				</div>
				<DialogFooter>
					<Button variant="outline" onClick={() => setRepositoryAction(null)}>
						Cancel
					</Button>
					<Button
						loading={startRepositoryWork.isPending}
						disabled={
							startRepositoryWork.isPending ||
							!tediId ||
							!projectId ||
							!task.trim() ||
							!outcome.trim()
						}
						onClick={() => startRepositoryWork.mutate()}
					>
						Create and start
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
	return { openRepositoryAction, repositoryWorkDialog };
}
