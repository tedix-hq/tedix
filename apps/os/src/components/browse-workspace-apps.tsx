import type { AppStarterSummary } from "@tedix/api-contract/schemas/os-blueprint-management";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import { LoadError } from "@/components/kumo/alert";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { canvasDocKey } from "@/lib/canvas-search";
import { commandPaletteWorkspacesQueryOptions } from "@/lib/query-options/workspaces";

const CreateAppDialog = lazy(() =>
	import("./create-app-dialog").then(({ CreateAppDialog }) => ({
		default: CreateAppDialog,
	})),
);

export function BrowseWorkspaceApps({
	currentWorkspaceId,
	starter,
	onClose,
}: {
	currentWorkspaceId?: string;
	starter?: AppStarterSummary;
	onClose: () => void;
}) {
	const navigate = useNavigate();
	const workspaces = useInfiniteQuery(
		commandPaletteWorkspacesQueryOptions(50, true),
	);
	const { hasNextPage, isFetching, isError, fetchNextPage } = workspaces;
	useEffect(() => {
		if (hasNextPage && !isFetching && !isError) void fetchNextPage();
	}, [hasNextPage, isFetching, isError, fetchNextPage]);
	const choices = workspaces.data?.pages.flatMap((page) => page.items) ?? [];
	const [workspaceId, setWorkspaceId] = useState<string>();
	const [target, setTarget] = useState<{ id: string; name: string }>();
	const chosen =
		choices.find(({ id }) => id === (workspaceId ?? currentWorkspaceId)) ??
		(workspaceId === undefined && choices.length === 1
			? choices[0]
			: undefined);
	return (
		<>
			<Dialog
				open={!target}
				onOpenChange={(open) => {
					if (!open && !target) onClose();
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>
							{starter ? `Preview ${starter.name}` : "Browse workspace apps"}
						</DialogTitle>
						<DialogDescription>
							Choose the workspace where you want to preview and add{" "}
							{starter ? "this app" : "an app"}.
						</DialogDescription>
					</DialogHeader>
					<KumoSelect
						id="workspace-app-destination"
						label="Workspace"
						value={chosen?.id ?? null}
						placeholder="Choose a workspace"
						items={choices.map(({ id, name }) => ({ value: id, label: name }))}
						onValueChange={(value) => setWorkspaceId(value ?? undefined)}
						disabled={!choices.length}
					/>
					{isError && (
						<LoadError
							title="Some workspaces could not be loaded"
							error={workspaces.error}
							onRetry={() =>
								void (workspaces.isFetchNextPageError
									? fetchNextPage()
									: workspaces.refetch())
							}
							retrying={isFetching}
						/>
					)}
					{workspaces.isSuccess && !hasNextPage && choices.length === 0 && (
						<Text as="p" role="body">
							You don’t have a workspace where you can add apps yet.
						</Text>
					)}
					<DialogFooter>
						<Button
							disabled={!chosen}
							onClick={() => {
								if (chosen) setTarget(chosen);
							}}
						>
							{starter ? "Preview app" : "Browse apps"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			{target && (
				<Suspense fallback={null}>
					<CreateAppDialog
						catalogOnly
						workspaceId={target.id}
						workspaceName={target.name}
						initialStarter={starter}
						onClose={onClose}
						onCreated={(gadget) =>
							void navigate({
								to: "/workspace/$workspaceId",
								params: { workspaceId: gadget.workspaceId },
								search: {
									workpiece: canvasDocKey({ type: "gadget", id: gadget.id }),
									pane: "workpiece",
								},
							})
						}
					/>
				</Suspense>
			)}
		</>
	);
}
