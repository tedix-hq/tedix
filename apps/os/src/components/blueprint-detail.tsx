import { DownloadSimple, Trash } from "@phosphor-icons/react";
import type {
	OsBlueprintVisibility,
	OsBlueprintWithVisibility,
} from "@tedix/api-contract/schemas/os-blueprint-gallery";
import type { OsBlueprintStatus } from "@tedix/api-contract/schemas/os-blueprint-lineage";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { DetailLayout } from "@/components/kumo/page-shell";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import { BlueprintProvisioningApply } from "@/components/blueprint-provisioning-apply";
import { IconFrame } from "@/components/kumo/icon-frame";
import { PageBack } from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import {
	BLUEPRINT_GALLERY_LIMIT,
	blueprintDetailQueryOptions,
	blueprintRevisionsQueryOptions,
	blueprintGalleryQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	useOsFormattingPreferences,
	formatCount,
	sentenceCase,
} from "@/lib/format";
import { ListSkeleton } from "@/components/list-skeleton";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	requirementsSummaryText,
	EditorLabel,
	DefinitionEditor,
} from "./blueprint-definition-editor";
import {
	blueprintAdditionsFromDefinition,
	InstantiateForm,
} from "./blueprint-instantiate-form";
import { downloadBlueprintPackage } from "./blueprint-package";

const BlueprintIcon = SURFACE_ICONS.blueprints;

const STATUS_VARIANTS: Record<OsBlueprintStatus, BadgeVariant> = {
	draft: "info",
	published: "success",
	archived: "secondary",
};

function blueprintStatusVariant(status: OsBlueprintStatus): BadgeVariant {
	return STATUS_VARIANTS[status];
}

/** Why a template action was refused, in plain words. */
export function templateActionRefusal(
	error: unknown,
	action:
		| "archive"
		| "restore"
		| "delete"
		| "publish"
		| "change gallery visibility for",
): string {
	if (isAuthorizationError(error))
		return `You are not allowed to ${action} this template. Ask an organization admin (permission os:admin) to do it.`;
	return errorMessage(
		error,
		`Something went wrong and we could not ${action} this template.`,
	);
}

export function BlueprintStatus({
	blueprint,
}: {
	blueprint: OsBlueprintWithVisibility;
}) {
	return (
		<Badge
			variant={blueprintStatusVariant(blueprint.status)}
			data-status={blueprint.status}
		>
			{sentenceCase(blueprint.status)}
		</Badge>
	);
}

function DefinitionSummary({
	definition,
}: {
	definition: OsBlueprintDefinition;
}) {
	useOsFormattingPreferences();
	return (
		<Text role="label" tone="secondary" className="m-0">
			{formatCount(definition.gadgets.length)}{" "}
			{definition.gadgets.length === 1 ? "app" : "apps"} ·{" "}
			{requirementsSummaryText(definition.requirements)}
		</Text>
	);
}

export function BlueprintDetail({
	blueprintId,
	onBack,
}: {
	blueprintId: string;
	onBack: () => void;
}) {
	useOsFormattingPreferences();
	const queryClient = useQueryClient();
	const detail = useQuery(blueprintDetailQueryOptions(blueprintId));
	const revisions = useQuery(blueprintRevisionsQueryOptions(blueprintId));

	const publish = useMutation({
		mutationFn: () => osApi.osWorkspaces.blueprints.publish({ blueprintId }),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: blueprintRevisionsQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
		},
	});

	const setVisibility = useMutation({
		mutationFn: (visibility: OsBlueprintVisibility) =>
			osApi.osWorkspaces.blueprints.setVisibility({ blueprintId, visibility }),
		onSuccess: () => {
			queryClient.invalidateQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
			queryClient.invalidateQueries({
				queryKey: blueprintGalleryQueryOptions(BLUEPRINT_GALLERY_LIMIT)
					.queryKey,
			});
		},
	});

	const [confirming, setConfirming] = useState<"archive" | "delete" | null>(
		null,
	);
	const refreshAfterChange = () => {
		queryClient.invalidateQueries({
			queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
		});
		queryClient.invalidateQueries({ queryKey: osQueryKeys.blueprints() });
		queryClient.invalidateQueries({
			queryKey: blueprintGalleryQueryOptions(BLUEPRINT_GALLERY_LIMIT).queryKey,
		});
	};
	const archive = useMutation({
		mutationFn: () => osApi.osWorkspaces.blueprints.archive({ blueprintId }),
		onSuccess: () => {
			setConfirming(null);
			refreshAfterChange();
		},
	});
	const restore = useMutation({
		mutationFn: () => osApi.osWorkspaces.blueprints.restore({ blueprintId }),
		onSuccess: refreshAfterChange,
	});
	const deletePermanently = useMutation({
		mutationFn: () => osApi.osWorkspaces.blueprints.delete({ blueprintId }),
		onSuccess: () => {
			onBack();
			queryClient.removeQueries({
				queryKey: blueprintDetailQueryOptions(blueprintId).queryKey,
			});
			refreshAfterChange();
		},
	});

	const exportPackage = useMutation({
		mutationFn: (revisionId?: string) =>
			osApi.osWorkspaces.blueprints.export({ blueprintId, revisionId }),
		onSuccess: ({ export: portableExport }) => {
			downloadBlueprintPackage(
				portableExport,
				portableExport.blueprint.name,
				portableExport.revision.revision,
			);
		},
	});

	const back = <PageBack onClick={onBack}>All templates</PageBack>;
	const leading = (
		<IconFrame aria-hidden>
			<BlueprintIcon size={20} />
		</IconFrame>
	);
	if (detail.isPending || detail.isError) {
		return (
			<DetailLayout
				back={back}
				leading={leading}
				isPending={detail.isPending}
				error={
					detail.isError && (
						<LoadError
							title="The template is unavailable"
							error={detail.error}
							onRetry={detail.refetch}
							retrying={detail.isFetching}
						/>
					)
				}
			/>
		);
	}

	const { blueprint, currentRevision } = detail.data;

	const content = (
		<Surface
			data-slot="blueprint-detail"
			className="grid min-w-0 gap-4 px-4 py-4"
		>
			<div className="grid gap-2">
				<EditorLabel>Portable package</EditorLabel>
				<div className="flex flex-wrap items-center gap-2">
					<Button
						disabled={currentRevision === null || exportPackage.isPending}
						loading={exportPackage.isPending}
						onClick={() => exportPackage.mutate(currentRevision?.id)}
						size="sm"
						variant="outline"
					>
						<DownloadSimple size={14} />
						{exportPackage.isPending ? "Exporting…" : "Export package"}
					</Button>
					<Text as="span" role="label" tone="secondary">
						Executable design and typed dependency shapes only — never
						credentials, live data, chat, or private memory.
					</Text>
				</div>
				{currentRevision === null && (
					<Text as="span" role="label" tone="secondary">
						Record a definition revision before exporting.
					</Text>
				)}
				{exportPackage.isSuccess && (
					<span className="text-kumo-success type-tedix-label" role="status">
						Portable package downloaded.
					</span>
				)}
				{exportPackage.isError && (
					<Alert variant="destructive">
						<AlertTitle>Exporting the package failed</AlertTitle>
						<AlertDescription>
							{errorMessage(
								exportPackage.error,
								"Could not download the template package.",
							)}
						</AlertDescription>
					</Alert>
				)}
			</div>

			{revisions.isError && (
				<LoadError
					title="Template versions could not be loaded."
					error={revisions.error}
					onRetry={revisions.refetch}
					retrying={revisions.isFetching}
				/>
			)}
			{revisions.isPending && (
				<div
					className="grid gap-2"
					data-slot="blueprint-versions"
					role="status"
					aria-busy="true"
					aria-label="Loading versions"
				>
					<EditorLabel>Versions</EditorLabel>
					<ListSkeleton rows={2} rowClassName="h-5" />
				</div>
			)}
			{revisions.data && revisions.data.revisions.length > 0 && (
				<div className="grid gap-2" data-slot="blueprint-versions">
					<EditorLabel>Versions</EditorLabel>
					<ul className="grid gap-1">
						{revisions.data.revisions.map((row) => (
							<li
								key={row.id}
								className="flex flex-wrap items-center gap-x-2 gap-y-1 text-kumo-subtle type-tedix-label"
							>
								<span className="text-kumo-default">
									Version {row.revision}
								</span>
								<span>
									· saved{" "}
									<time
										dateTime={row.createdAt}
										title={absoluteTime(row.createdAt)}
									>
										{relativeTime(row.createdAt)}
									</time>{" "}
									by {row.createdByKind}
								</span>
								{row.id === revisions.data.currentRevisionId && (
									<span>· current</span>
								)}
								{row.publishedAt && (
									<span>
										· published{" "}
										<time
											dateTime={row.publishedAt}
											title={absoluteTime(row.publishedAt)}
										>
											{relativeTime(row.publishedAt)}
										</time>
									</span>
								)}
								<Button
									size="sm"
									variant="outline"
									aria-label={`Export version ${row.revision}`}
									disabled={exportPackage.isPending}
									onClick={() => exportPackage.mutate(row.id)}
								>
									<DownloadSimple size={14} />
									Export
								</Button>
							</li>
						))}
					</ul>
				</div>
			)}

			{blueprint.status === "draft" ? (
				<DefinitionEditor
					key={currentRevision?.id ?? "unrevised"}
					blueprintId={blueprintId}
					currentRevision={currentRevision}
				/>
			) : currentRevision ? (
				<DefinitionSummary definition={currentRevision.definition} />
			) : null}

			{/* AUTHORITATIVE-ONLY. Publish stamps `publishedAt` and there is no
		    unpublish verb, so nothing here may render as published before the
		    server says so — the button stays busy and states the wait. */}
			{blueprint.status === "draft" && (
				<div
					className="flex flex-wrap items-center gap-2"
					data-pending={publish.isPending || undefined}
					aria-busy={publish.isPending || undefined}
				>
					<Button
						size="sm"
						loading={publish.isPending}
						disabled={currentRevision === null || publish.isPending}
						onClick={() => publish.mutate()}
					>
						{publish.isPending ? "Publishing…" : "Publish"}
					</Button>
					{publish.isPending && (
						<span className="text-kumo-subtle type-tedix-label" role="status">
							Waiting for the server to confirm the publish…
						</span>
					)}
					{currentRevision === null && (
						<Text as="span" role="label" tone="secondary">
							Record a definition revision before publishing.
						</Text>
					)}
				</div>
			)}
			{publish.isError && (
				<Alert variant="destructive">
					<AlertTitle>Publishing failed</AlertTitle>
					<AlertDescription>
						{templateActionRefusal(publish.error, "publish")}
					</AlertDescription>
				</Alert>
			)}

			{blueprint.status === "published" && (
				<>
					<div className="grid gap-2">
						<EditorLabel>Gallery</EditorLabel>
						{/* Cross-org disclosure: `catalog` exposes this blueprint to every
					    authenticated tenant. Retractable, but the disclosure is not,
					    so the switch never moves before the server confirms. */}
						<div
							className="flex flex-wrap items-center gap-2"
							data-pending={setVisibility.isPending || undefined}
							aria-busy={setVisibility.isPending || undefined}
						>
							<Button
								size="sm"
								variant="outline"
								loading={setVisibility.isPending}
								disabled={setVisibility.isPending}
								onClick={() =>
									setVisibility.mutate(
										blueprint.visibility === "catalog" ? "org" : "catalog",
									)
								}
							>
								{setVisibility.isPending
									? "Saving…"
									: blueprint.visibility === "catalog"
										? "Remove from gallery"
										: "Publish to gallery"}
							</Button>
							<Text as="span" role="label" tone="secondary">
								{blueprint.visibility === "catalog"
									? "Listed in the cross-organization Explore gallery."
									: "Private to your organization."}
							</Text>
						</div>
						{setVisibility.isError && (
							<Alert variant="destructive">
								<AlertTitle>Updating gallery visibility failed</AlertTitle>
								<AlertDescription>
									{templateActionRefusal(
										setVisibility.error,
										"change gallery visibility for",
									)}
								</AlertDescription>
							</Alert>
						)}
					</div>
					<div className="grid gap-2">
						<EditorLabel>Create workspace</EditorLabel>
						<InstantiateForm
							blueprintId={blueprintId}
							revisionId={currentRevision?.id}
							resourceRequirements={
								currentRevision?.definition.requirements?.resources
							}
							additions={
								currentRevision
									? blueprintAdditionsFromDefinition(currentRevision.definition)
									: undefined
							}
							request={(workspaceName, resourceBindings) =>
								osApi.osWorkspaces.blueprints.instantiate({
									blueprintId,
									workspaceName,
									...(resourceBindings.length > 0 ? { resourceBindings } : {}),
								})
							}
						/>
					</div>
					{currentRevision?.definition.provisioning && (
						<div className="grid gap-2">
							<EditorLabel>Apply setup</EditorLabel>
							<BlueprintProvisioningApply
								blueprintId={blueprintId}
								provisioning={currentRevision.definition.provisioning}
							/>
						</div>
					)}
				</>
			)}

			<div className="grid gap-2">
				<EditorLabel>Archive</EditorLabel>
				<div className="flex flex-wrap items-center gap-2">
					{blueprint.status === "archived" ? (
						<>
							<Button
								size="sm"
								variant="outline"
								loading={restore.isPending}
								disabled={restore.isPending}
								onClick={() => restore.mutate()}
							>
								{restore.isPending ? "Restoring…" : "Restore"}
							</Button>
							<Button
								size="sm"
								variant="destructive"
								onClick={() => {
									deletePermanently.reset();
									setConfirming("delete");
								}}
							>
								<Trash size={14} /> Delete permanently
							</Button>
						</>
					) : (
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								archive.reset();
								setConfirming("archive");
							}}
						>
							Archive
						</Button>
					)}
				</div>
				{restore.isError && (
					<Alert variant="destructive">
						<AlertTitle>Restoring failed</AlertTitle>
						<AlertDescription>
							{templateActionRefusal(restore.error, "restore")}
						</AlertDescription>
					</Alert>
				)}
			</div>
			<ConfirmDialog
				open={confirming === "archive"}
				onOpenChange={(open) => !open && setConfirming(null)}
				title="Archive this template?"
				description="It can no longer be used to create workspaces and leaves the gallery. Its versions are kept, and you can restore it later."
				confirmLabel="Archive"
				pendingLabel="Archiving…"
				retryLabel="Try again"
				isPending={archive.isPending}
				error={
					archive.isError
						? templateActionRefusal(archive.error, "archive")
						: undefined
				}
				onConfirm={() => archive.mutate()}
			/>
			<ConfirmDialog
				open={confirming === "delete"}
				onOpenChange={(open) => !open && setConfirming(null)}
				title="Delete this template permanently?"
				description="All of its versions are deleted and this cannot be undone. Workspaces already created from it keep their record of where they came from."
				confirmLabel="Delete permanently"
				pendingLabel="Deleting…"
				retryLabel="Try again"
				destructive
				isPending={deletePermanently.isPending}
				error={
					deletePermanently.isError
						? templateActionRefusal(deletePermanently.error, "delete")
						: undefined
				}
				onConfirm={() => deletePermanently.mutate()}
			/>
		</Surface>
	);

	return (
		<DetailLayout
			back={back}
			leading={leading}
			title={blueprint.name}
			description={blueprint.description}
			status={<BlueprintStatus blueprint={blueprint} />}
			meta={
				<>
					{blueprint.visibility === "catalog" && <li>In gallery</li>}
					<li>
						{currentRevision
							? `Version ${currentRevision.revision}`
							: "No version yet"}
					</li>
					<li>
						Created{" "}
						<time
							dateTime={blueprint.createdAt}
							title={absoluteTime(blueprint.createdAt)}
						>
							{relativeTime(blueprint.createdAt)}
						</time>
					</li>
					{currentRevision?.publishedAt && (
						<li>
							Published{" "}
							<time
								dateTime={currentRevision.publishedAt}
								title={absoluteTime(currentRevision.publishedAt)}
							>
								{relativeTime(currentRevision.publishedAt)}
							</time>
						</li>
					)}
				</>
			}
		>
			{content}
		</DetailLayout>
	);
}
