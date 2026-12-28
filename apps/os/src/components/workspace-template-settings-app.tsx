import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ArchiveDefinitionButton } from "@/components/archive-definition-button";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionHeader,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import {
	NewTemplateSetForm,
	PublishRevisionEditor,
} from "./workspace-template-settings-forms";
import { TemplateSetRevisions } from "./workspace-template-settings-revisions";

export function WorkspaceTemplateSettingsApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const sets = useQuery(
		osQuery.controlPlane.listWorkspaceTemplateSets.queryOptions({
			input: { includeSystem: true },
		}),
	);
	const [open, setOpen] = useState<{
		family: string;
		revisionId: string;
	} | null>(null);
	const [creating, setCreating] = useState(false);
	const [publishing, setPublishing] = useState<string | null>(null);

	return (
		<PageSection>
			<SectionHeader>
				<SectionTitle>Workspace template sets</SectionTitle>
				{!creating && sets.isSuccess && (
					<SectionActions>
						<Button size="sm" onClick={() => setCreating(true)}>
							New set
						</Button>
					</SectionActions>
				)}
			</SectionHeader>
			{creating && sets.isSuccess && (
				<NewTemplateSetForm
					starters={sets.data.data}
					onDone={() => setCreating(false)}
				/>
			)}
			{sets.isPending ? (
				<ListSkeleton />
			) : sets.isError ? (
				<LoadError
					title="Workspace template sets could not be loaded"
					error={sets.error}
					onRetry={() => void sets.refetch()}
					retrying={sets.isFetching}
				/>
			) : sets.data.data.length === 0 ? (
				<Text tone="secondary">There are no workspace template sets.</Text>
			) : (
				<Collection aria-label="Workspace template sets">
					{sets.data.data.map((set) => {
						const family = `${set.scope}:${set.slug}`;
						const expanded = open?.family === family;
						const editable =
							set.scope === "organization" &&
							set.organizationId === organizationId;
						return (
							<li className="grid min-w-0 gap-3 px-4 py-3" key={family}>
								<div className="flex items-start justify-between gap-3">
									<div className="min-w-0">
										<Text weight="medium">{set.name}</Text>
										<Text tone="secondary" role="label">
											{set.scope === "system" ? "System" : "Organization"} ·
											Version {set.version}
										</Text>
										{set.description && <Text>{set.description}</Text>}
									</div>
									<div className="flex shrink-0 gap-2">
										{editable && publishing !== family && (
											<Button
												size="sm"
												variant="outline"
												aria-label={`Publish revision of ${set.name}`}
												onClick={() => setPublishing(family)}
											>
												Publish revision
											</Button>
										)}
										<Button
											size="sm"
											variant="outline"
											aria-expanded={expanded}
											onClick={() =>
												setOpen(
													expanded ? null : { family, revisionId: set.id },
												)
											}
										>
											{expanded ? "Hide versions" : "Earlier versions"}
										</Button>
										{editable && set.status === "active" && (
											<ArchiveDefinitionButton
												noun="workspace template set"
												name={set.name}
												archive={(acknowledgeDependents) =>
													osApi.controlPlane.deleteWorkspaceTemplateSet({
														id: set.id,
														acknowledgeDependents,
													})
												}
											/>
										)}
									</div>
								</div>
								{editable && publishing === family && (
									<PublishRevisionEditor
										head={set}
										onDone={() => setPublishing(null)}
									/>
								)}
								{expanded && (
									<TemplateSetRevisions
										revisionId={open.revisionId}
										canRestore={editable}
									/>
								)}
							</li>
						);
					})}
				</Collection>
			)}
		</PageSection>
	);
}
