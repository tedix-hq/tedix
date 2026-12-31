import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { OsBlueprintGalleryItem } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	BLUEPRINT_GALLERY_LIMIT,
	blueprintGalleryQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { SURFACE_ICONS } from "@/lib/surface-icons";

/** How many templates the empty workspace list offers. */
export const WORKSPACE_TEMPLATE_STARTERS = 3;

/** Featured templates first, then the rest in gallery order. */
export function pickTemplateStarters(
	items: readonly OsBlueprintGalleryItem[],
): OsBlueprintGalleryItem[] {
	return [
		...items.filter((item) => item.featured),
		...items.filter((item) => !item.featured),
	].slice(0, WORKSPACE_TEMPLATE_STARTERS);
}

/** The API answers CONFLICT when the workspace name is already in use. */
function isNameTaken(error: unknown): boolean {
	return (error as { code?: unknown } | null)?.code === "CONFLICT";
}

/**
 * Template cards for a person with no workspace yet. Templates that need
 * inputs open gallery setup; simple templates create and open a workspace.
 */
export function WorkspaceTemplateStarters({
	onCreated,
}: {
	onCreated: (workspaceId: string) => void;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const gallery = useQuery({
		...blueprintGalleryQueryOptions(BLUEPRINT_GALLERY_LIMIT),
		retry: false,
	});
	const create = useMutation({
		mutationFn: async (item: OsBlueprintGalleryItem) => {
			const { blueprint } = await queryClient.fetchQuery({
				...osQuery.osWorkspaces.blueprints.galleryPage.queryOptions({
					input: { blueprintId: item.id },
				}),
				retry: false,
				staleTime: 0,
			});
			if (
				blueprint.sheetInputs.length ||
				blueprint.needs.resources.length ||
				blueprint.starterPreview
			)
				return null;
			return osApi.osWorkspaces.blueprints.instantiateFromGallery({
				blueprintId: item.id,
				workspaceName: item.name,
			});
		},
		onSuccess: (result, item) => {
			if (!result) {
				return navigate({
					to: "/blueprints",
					search: { view: "explore", install: item.id },
				});
			}
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspaces(),
			});
			void queryClient.invalidateQueries({
				queryKey: osQueryKeys.blueprints(),
			});
			onCreated(result.workspace.id);
		},
	});
	const starters = pickTemplateStarters(gallery.data?.items ?? []);
	if (gallery.isError && starters.length === 0) {
		return (
			<LoadError
				title="Starter templates could not be loaded."
				error={gallery.error}
				onRetry={gallery.refetch}
				retrying={gallery.isFetching}
			/>
		);
	}
	if (starters.length === 0) return null;
	const TemplateIcon = SURFACE_ICONS.blueprints;

	return (
		<section
			aria-labelledby="workspace-template-starters"
			className="grid gap-3"
		>
			<div className="grid gap-0.5">
				<Text
					as="h2"
					id="workspace-template-starters"
					role="body"
					tone="strong"
					weight="medium"
					className="m-0"
				>
					Start from a template
				</Text>
				<Text role="label" tone="secondary" className="m-0">
					Each one creates a workspace with its apps already set up.
				</Text>
			</div>
			<ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
				{starters.map((item) => (
					<Surface
						render={<li />}
						key={item.id}
						tier="panel"
						className="flex min-w-0 flex-col gap-3 p-3"
					>
						<div className="flex min-w-0 items-start gap-3">
							<IconFrame aria-hidden size="sm">
								<TemplateIcon size={16} />
							</IconFrame>
							<div className="grid min-w-0 flex-1 gap-0.5">
								<Text
									as="strong"
									role="body"
									tone="strong"
									weight="medium"
									className="break-words [overflow-wrap:anywhere]"
								>
									{item.name}
								</Text>
								<Text as="span" role="label" tone="secondary">
									{item.gadgetCount === 1
										? "1 app"
										: `${item.gadgetCount} apps`}{" "}
									· by {item.organizationName}
								</Text>
								{item.description ? (
									<Text
										as="span"
										role="label"
										tone="secondary"
										className="line-clamp-3 break-words [overflow-wrap:anywhere]"
									>
										{item.description}
									</Text>
								) : null}
							</div>
						</div>
						<Button
							loading={create.isPending && create.variables.id === item.id}
							aria-label={`Start a workspace from ${item.name}`}
							className="mt-auto w-full"
							disabled={create.isPending || create.isSuccess}
							onClick={() => create.mutate(item)}
							size="sm"
							variant="outline"
						>
							Use this template
						</Button>
					</Surface>
				))}
			</ul>
			{create.isError ? (
				<Alert variant="destructive">
					<AlertTitle>Couldn't start from this template</AlertTitle>
					<AlertDescription className="break-words">
						{isNameTaken(create.error)
							? `A workspace named “${create.variables.name}” already exists.`
							: errorMessage(
									create.error,
									"Could not create a workspace from this template.",
								)}{" "}
						<Link
							href={`/blueprints?view=explore&install=${create.variables.id}`}
						>
							{isNameTaken(create.error)
								? "Pick another name"
								: "Check this template's setup"}
						</Link>
					</AlertDescription>
				</Alert>
			) : null}
		</section>
	);
}
