import { Robot } from "@phosphor-icons/react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { PersonalAgentEnrollment } from "@tedix/api-contract/schemas/personal-agent-inbound";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Alert, AlertDescription, LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Empty } from "@/components/kumo/empty";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { projectListPagesQueryOptions } from "@/lib/query-options/projects";
import { errorMessage } from "@/lib/orpc-error";

/** Enroll, list and revoke findings-only personal agents. */
export function PersonalAgentEnrollments() {
	const queryClient = useQueryClient();
	const list = useQuery(
		osQuery.personalAgentInbound.list.queryOptions({ input: {} }),
	);
	const projects = useInfiniteQuery(
		projectListPagesQueryOptions(100, { status: "active" }),
	);
	const {
		hasNextPage,
		isFetchingNextPage,
		isFetchNextPageError,
		fetchNextPage,
	} = projects;
	useEffect(() => {
		if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError)
			void fetchNextPage();
	}, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
	const activeProjects = (projects.data?.pages ?? [])
		.flatMap((page) => page.data)
		.filter((project) => project.status === "active" && project.objectiveId);
	const projectsLoaded = projects.isSuccess && !hasNextPage;
	const [name, setName] = useState("");
	const [imageUrl, setImageUrl] = useState("");
	const [projectId, setProjectId] = useState("");
	const [issuedToken, setIssuedToken] = useState<string | null>(null);
	const [toRevoke, setToRevoke] = useState<PersonalAgentEnrollment | null>(
		null,
	);
	const refresh = () =>
		queryClient.invalidateQueries({
			queryKey: osQueryKeys.personalAgentEnrollments(),
		});

	const enroll = useMutation({
		mutationFn: () =>
			osApi.personalAgentInbound.enroll({
				sourceAgentName: name.trim(),
				...(imageUrl.trim() ? { imageUrl: imageUrl.trim() } : {}),
				projectId,
			}),
		onSuccess: async (result) => {
			setIssuedToken(result.token);
			setName("");
			setImageUrl("");
			await refresh();
		},
	});
	const revoke = useMutation({
		mutationFn: (id: string) => osApi.personalAgentInbound.revoke({ id }),
		onSuccess: async () => {
			setToRevoke(null);
			await refresh();
		},
	});

	const selectedProject = activeProjects.find(
		(project) => project.id === projectId,
	);
	const canEnroll =
		projects.isSuccess &&
		!!selectedProject &&
		!!name.trim() &&
		!enroll.isPending;
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Personal agents</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			<form
				className="grid gap-3"
				onSubmit={(event) => {
					event.preventDefault();
					if (canEnroll) enroll.mutate();
				}}
			>
				<div className="grid gap-1">
					<Label htmlFor="personal-agent-name">Agent name</Label>
					<Input
						id="personal-agent-name"
						value={name}
						maxLength={100}
						onChange={(event) => setName(event.target.value)}
					/>
				</div>
				<div className="grid gap-1">
					<Label htmlFor="personal-agent-logo">Logo URL (optional)</Label>
					<Input
						id="personal-agent-logo"
						type="url"
						placeholder="https://"
						value={imageUrl}
						onChange={(event) => setImageUrl(event.target.value)}
					/>
				</div>
				{projects.isError || isFetchNextPageError ? (
					<LoadError
						title="Projects could not be loaded"
						error={projects.error}
						onRetry={() =>
							void (projects.isError ? projects.refetch() : fetchNextPage())
						}
						retrying={projects.isFetching}
					/>
				) : projectsLoaded && !activeProjects.length ? (
					<Empty
						appearance="inline"
						className="p-0"
						title="No eligible projects"
						description="An agent shares its findings with a project that serves a goal, and there is none yet. An organization owner or admin can link a project to a goal."
					/>
				) : (
					<KumoSelect<string>
						id="personal-agent-project"
						label="Project"
						loading={projects.isPending || hasNextPage}
						disabled={enroll.isPending}
						placeholder="Choose an active project"
						value={selectedProject?.id ?? null}
						onValueChange={(value) => setProjectId(value ?? "")}
						items={activeProjects.map(({ id, name }) => ({
							value: id,
							label: name,
						}))}
					/>
				)}
				{enroll.isError && (
					<Alert variant="destructive">
						<AlertDescription>{errorMessage(enroll.error)}</AlertDescription>
					</Alert>
				)}
				<div>
					<Button
						type="submit"
						loading={enroll.isPending}
						disabled={!canEnroll}
					>
						Add agent
					</Button>
				</div>
			</form>
			{issuedToken && (
				<Alert>
					<AlertDescription>
						Copy this token now. It is shown only once.
						<ClipboardText text={issuedToken} />
						<Button variant="secondary" onClick={() => setIssuedToken(null)}>
							Done
						</Button>
					</AlertDescription>
				</Alert>
			)}
			{list.isPending && <ListSkeleton rows={2} rowClassName="h-16" />}
			{list.isError && (
				<LoadError
					title="Personal agents could not be loaded"
					error={list.error}
					onRetry={() => {
						void list.refetch();
					}}
					retrying={list.isFetching}
				/>
			)}
			{list.data && list.data.length === 0 && (
				<Empty
					appearance="quiet"
					title="No personal agents yet"
					description="Add an agent to share its findings with a project."
				/>
			)}
			{list.data && list.data.length > 0 && (
				<SettingsRows>
					{list.data.map((row) => (
						<SettingsRow
							key={row.id}
							icon={Robot}
							title={row.sourceAgentName}
							description={row.active ? "Active" : "Revoked"}
						>
							{row.active ? (
								<Button
									size="sm"
									variant="outline"
									onClick={() => setToRevoke(row)}
								>
									Revoke
								</Button>
							) : null}
						</SettingsRow>
					))}
				</SettingsRows>
			)}
			<ConfirmDialog
				open={Boolean(toRevoke)}
				onOpenChange={(open) => {
					if (open) return;
					revoke.reset();
					setToRevoke(null);
				}}
				title="Revoke personal agent?"
				description={`${toRevoke?.sourceAgentName ?? ""} will no longer be able to send findings. Its token stops working.`}
				confirmLabel="Revoke agent"
				pendingLabel="Revoking…"
				destructive
				isPending={revoke.isPending}
				confirmDisabled={!toRevoke}
				error={revoke.isError ? revoke.error : undefined}
				onConfirm={() => {
					if (toRevoke) revoke.mutate(toRevoke.id);
				}}
			/>
		</PageSection>
	);
}
