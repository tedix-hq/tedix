import { errorMessage } from "@/lib/orpc-error";
import { WorkDefaultsStarter } from "@/components/work-defaults-starter";
import { useRef, useState } from "react";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type {
	OsBlueprintGalleryStarter,
	OsBlueprintWithVisibility,
} from "@tedix/api-contract/schemas/os-blueprint-gallery";
import {
	RUNNER_SUPERVISOR_ENTRY,
	RunnerSupervisorConfigSchema,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { CATALOG_SURFACE_ENTRY } from "@tedix/api-contract/schemas/os-catalog-surface";
import type {
	OsAppStarterSlot,
	OsWorkspaceResource,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type {
	OsGadget,
	OsGadgetManifest,
} from "@tedix/api-contract/schemas/os-gadgets";
import { projectWorkbookSheetRows } from "@tedix/api-contract/utils/catalog-sheet-rows";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	type OsAppStarterApp,
	singleAppStarter,
} from "@tedix/api-contract/utils/os-app-starter";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { AppStarterPreview } from "@/components/app-starter-preview";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { CreateOpenApiAppView } from "@/components/create-openapi-app-view";
import { Link } from "@/components/kumo/link";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import {
	sheetColumnMatch,
	starterSlotColumns,
	type StarterColumn,
} from "@/lib/app-starter-columns";
import {
	blueprintDetailQueryOptions,
	blueprintGalleryQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

/** Templates read for their app definition when the dialog opens, per source. */
const STARTER_SCAN_LIMIT = 25;
/** The slot choice that leaves a sheet to be connected later. */
const CONNECT_LATER = "later";
/** Workspace sheets whose column headers are read to suggest a sheet per slot. */
const SHEET_MATCH_LIMIT = 12;

export type AppStarter = {
	/** The template's blueprint id, in this organization or in the shared gallery. */
	id: string;
	name: string;
	description: string | null;
	app: OsAppStarterApp;
	slots: OsAppStarterSlot[];
};

const hostAgentStarter: AppStarter = {
	id: RUNNER_SUPERVISOR_ENTRY,
	name: "Host agent",
	description:
		"See when runners pick up Work, where it goes, and how providers are doing.",
	app: {
		name: "Host agent",
		manifest: {
			entry: RUNNER_SUPERVISOR_ENTRY,
			capabilities: [],
			config: RunnerSupervisorConfigSchema.parse(undefined),
		},
	},
	slots: [],
};

const isSheetResource = (resource: {
	providerId: string;
	resourceType: string;
}) => resource.providerId === "tedix" && resource.resourceType === "output";

const isLinkedArea = (resource: OsWorkspaceResource) =>
	resource.status === "active" &&
	resource.providerId === "tedix" &&
	resource.resourceType === "project" &&
	resource.connectionScope === "tenant" &&
	!resource.connectionInstanceId;

function starterWithSlots(
	template: { id: string; name: string; description: string | null },
	app: OsAppStarterApp,
	declared: OsAppStarterSlot[],
): AppStarter {
	const slots = declared.map(({ slot, label, resourceType = "output" }) => ({
		slot,
		label,
		resourceType,
	}));
	for (const grant of app.manifest.resourceGrants ?? [])
		if (!slots.some(({ slot }) => slot === grant.slot))
			slots.push({
				slot: grant.slot,
				label: sentence(grant.slot),
				resourceType: "output",
			});
	return {
		id: template.id,
		name: template.name,
		description: template.description,
		app,
		slots,
	};
}

function appStarterFrom(
	blueprint: OsBlueprintWithVisibility,
	definition: OsBlueprintDefinition | undefined,
): AppStarter | null {
	const starter = definition ? singleAppStarter(definition) : null;
	return starter
		? starterWithSlots(blueprint, starter.app, starter.resources)
		: null;
}

/** A shared gallery template, already checked by the server as a starter. */
function galleryAppStarter(starter: OsBlueprintGalleryStarter): AppStarter {
	return starterWithSlots(starter, starter.app, starter.resources);
}

/**
 * Gallery templates this organization already has: its own published ones
 * and the ones they were copied from. Those show once, as the local copy.
 */
function ownTemplateIds(blueprints: OsBlueprintWithVisibility[]) {
	const ids = new Set<string>();
	for (const blueprint of blueprints) {
		ids.add(blueprint.id);
		for (const ancestor of blueprint.lineage?.chain ?? [])
			ids.add(ancestor.blueprintId);
	}
	return ids;
}

function sentence(slot: string) {
	const words = slot.replaceAll("_", " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Built-in apps open instantly; runtime apps build their code first. */
function starterOrder(left: AppStarter, right: AppStarter) {
	const rank = (starter: AppStarter) =>
		starter.app.manifest.entry === CATALOG_SURFACE_ENTRY ? 0 : 1;
	return rank(left) - rank(right) || left.name.localeCompare(right.name);
}

/**
 * Points an app's grants and settings at the workspace slots chosen for it.
 * Settings name a slot under the key `slot` or a key ending in `Slot`, the
 * convention every sheet-reading app config uses; other values stay as they
 * are, so a column that happens to share a slot's name is never rewritten.
 */
export function remapManifestSlots(
	manifest: OsGadgetManifest,
	slots: ReadonlyMap<string, string>,
): OsGadgetManifest {
	const rename = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(rename);
		if (!value || typeof value !== "object") return value;
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [
				key,
				(key === "slot" || key.endsWith("Slot")) &&
				typeof entry === "string" &&
				slots.has(entry)
					? slots.get(entry)
					: rename(entry),
			]),
		);
	};
	return {
		...manifest,
		...(manifest.resourceGrants
			? {
					resourceGrants: manifest.resourceGrants.map((grant) => ({
						...grant,
						slot: slots.get(grant.slot) ?? grant.slot,
					})),
				}
			: {}),
		...(manifest.config === undefined
			? {}
			: { config: rename(manifest.config) as OsGadgetManifest["config"] }),
	};
}

/**
 * The sheet each slot of a starter reads unless the person picks another: the
 * workspace sheet that has the most of the columns the starter reads, each
 * sheet for one slot only. A slot no sheet fits stays unconnected.
 */
function suggestedSheets(
	slots: readonly Pick<OsAppStarterSlot, "slot" | "label">[],
	columns: ReadonlyMap<string, readonly StarterColumn[]>,
	sheetHeaders: ReadonlyMap<string, ReadonlySet<string>>,
) {
	const suggested = new Map<string, string>();
	const used = new Set<string>();
	for (const { slot } of slots) {
		const wanted = columns.get(slot);
		let best = 0;
		for (const [sheetId, headers] of wanted ? sheetHeaders : []) {
			const match = used.has(sheetId) ? 0 : sheetColumnMatch(wanted!, headers);
			if (match <= best) continue;
			best = match;
			suggested.set(slot, sheetId);
		}
		const sheetId = suggested.get(slot);
		if (sheetId) used.add(sheetId);
	}
	return suggested;
}

/** The template's own slot name when it is free, otherwise the next numbered one. */
export function freeSlot(preferred: string, taken: ReadonlySet<string>) {
	if (!taken.has(preferred)) return preferred;
	for (let suffix = 2; ; suffix += 1) {
		const ending = `_${suffix}`;
		const candidate = preferred.slice(0, 120 - ending.length) + ending;
		if (!taken.has(candidate)) return candidate;
	}
}

export function CreateAppDialog({
	workspaceId,
	onCreated,
	onClose,
}: {
	workspaceId: string;
	onCreated: (gadget: OsGadget) => void;
	onClose: () => void;
}) {
	const client = useQueryClient();
	const published = useQuery({
		...osQuery.osWorkspaces.blueprints.list.queryOptions({
			input: { status: "published", limit: STARTER_SCAN_LIMIT },
		}),
		retry: false,
	});
	const details = useQueries({
		queries: (published.data?.items ?? [])
			.filter((blueprint) => blueprint.currentRevisionId)
			.map((blueprint) => ({
				...blueprintDetailQueryOptions(blueprint.id),
				retry: false,
			})),
	});
	const gallery = useQuery({
		...blueprintGalleryQueryOptions(STARTER_SCAN_LIMIT),
		retry: false,
	});
	// Wait for this organization's own templates so a copy never shows twice.
	// A template with more apps sets up a whole workspace; skip reading it.
	const ownIds = published.data ? ownTemplateIds(published.data.items) : null;
	const sharedStarters = useQueries({
		queries: (ownIds ? (gallery.data?.items ?? []) : [])
			.filter((item) => item.gadgetCount === 1 && !ownIds?.has(item.id))
			.map((item) => ({
				...osQuery.osWorkspaces.blueprints.galleryStarter.queryOptions({
					input: { blueprintId: item.id },
				}),
				retry: false,
			})),
	});
	const detailsPending =
		details.some((detail) => detail.isPending) ||
		sharedStarters.some((detail) => detail.isPending);
	const starters = details
		.flatMap((detail) =>
			detail.data
				? [
						appStarterFrom(
							detail.data.blueprint,
							detail.data.currentRevision?.definition,
						),
					]
				: [],
		)
		.filter((starter): starter is AppStarter => starter !== null)
		.concat(
			sharedStarters.flatMap((detail) =>
				detail.data ? [galleryAppStarter(detail.data.starter)] : [],
			),
		)
		.sort(starterOrder);
	const outputs = useQuery(canvasOutputsQueryOptions(workspaceId));
	const sheets = (outputs.data?.items ?? []).filter(
		(output) => output.kind === "sheet" && output.status === "active",
	);
	const needsAreas = starters.some(({ slots }) =>
		slots.some(({ resourceType }) => resourceType === "project"),
	);
	const resources = useQuery({
		...workspaceResourcesQueryOptions(workspaceId),
		enabled: needsAreas,
	});
	const areas = (resources.data?.items ?? []).filter(isLinkedArea);
	// The sheets' headers, read once a starter is known to read a sheet.
	const matchedSheets = starters.some(({ slots }) =>
		slots.some(({ resourceType }) => resourceType === "output"),
	)
		? sheets.slice(0, SHEET_MATCH_LIMIT)
		: [];
	const sheetReads = useQueries({
		queries: matchedSheets.map((sheet) => ({
			...outputDetailQueryOptions(sheet.id),
			retry: false,
		})),
	});
	const sheetHeaders = new Map<string, ReadonlySet<string>>();
	matchedSheets.forEach((sheet, index) => {
		const content = sheetReads[index]?.data?.currentRevision.content;
		if (content?.kind !== "sheet") return;
		const first = projectWorkbookSheetRows(content)[0];
		sheetHeaders.set(
			sheet.id,
			new Set(first ? Object.keys(first) : content.columns),
		);
	});
	const matching = sheetReads.some((read) => read.isPending);

	const [bindings, setBindings] = useState<Record<string, string>>({});
	const suggestions = new Map(
		starters.map((starter) => [
			starter.id,
			suggestedSheets(
				starter.slots.filter(({ resourceType }) => resourceType === "output"),
				starterSlotColumns(starter.app.manifest),
				sheetHeaders,
			),
		]),
	);
	const sheetFor = (starter: AppStarter, slot: string) =>
		bindings[`${starter.id}:${slot}`] ??
		suggestions.get(starter.id)?.get(slot) ??
		CONNECT_LATER;
	const areaFor = (starter: AppStarter, slot: string) => {
		const selected = bindings[`${starter.id}:${slot}`];
		return selected
			? areas.find((area) => area.id === selected)
			: areas.length === 1
				? areas[0]
				: undefined;
	};
	const created = useRef(new Map<string, OsGadget>());

	const create = useMutation({
		mutationFn: async (chosen: AppStarter) => {
			// Every slot ever used in this workspace, removed ones included:
			// slot names stay reserved after a sheet is disconnected.
			const existing = await osApi.osWorkspaces.resources.list({
				workspaceId,
				limit: 200,
			});
			const taken = new Set(
				existing.items.flatMap((row) => (row.slot ? [row.slot] : [])),
			);
			const slotMap = new Map<string, string>();
			const projectSlot = chosen.slots.find(
				({ resourceType }) => resourceType === "project",
			)?.slot;
			let projectId: string | undefined;
			if (projectSlot) {
				const selected = areaFor(chosen, projectSlot);
				const area = existing.items.find(
					(row) => row.id === selected?.id && isLinkedArea(row),
				);
				if (!area) {
					void resources.refetch();
					throw new Error("Choose an area that is linked to this workspace.");
				}
				const assigned = await bindExisting(area, projectSlot);
				taken.add(assigned);
				slotMap.set(projectSlot, assigned);
				projectId = area.providerResourceId;
			}
			for (const { slot, resourceType } of chosen.slots) {
				if (resourceType !== "output") continue;
				const outputId = sheetFor(chosen, slot);
				const sheet =
					outputId !== CONNECT_LATER
						? sheets.find((row) => row.id === outputId)
						: undefined;
				const target = sheet ? await bindSheet(sheet, slot) : null;
				const assigned = target ?? freeSlot(slot, taken);
				taken.add(assigned);
				slotMap.set(slot, assigned);
			}

			async function bindExisting(row: OsWorkspaceResource, preferred: string) {
				if (row.slot) return row.slot;
				const slot = freeSlot(preferred, taken);
				await osApi.osWorkspaces.resources.rename({
					workspaceId,
					resourceId: row.id,
					slot,
					expectedUpdatedAt: row.updatedAt,
				});
				return slot;
			}

			async function bindSheet(
				sheet: { id: string; title: string },
				preferred: string,
			) {
				const row = existing.items.find(
					(candidate: OsWorkspaceResource) =>
						isSheetResource(candidate) &&
						candidate.connectionScope === "tenant" &&
						!candidate.connectionInstanceId &&
						candidate.providerResourceId === sheet.id,
				);
				if (row?.status === "active") return bindExisting(row, preferred);
				const slot = freeSlot(preferred, taken);
				const { resource } = await osApi.osWorkspaces.resources.create({
					workspaceId,
					slot,
					selection: {
						providerId: "tedix",
						connectionScope: "tenant",
						resourceType: "output",
						providerResourceId: sheet.id,
						name: sheet.title,
						requiredScopes: [],
						metadata: {},
					},
				});
				return resource.slot ?? slot;
			}

			// A retry after a failed first revision reuses the app it made.
			const gadget =
				created.current.get(chosen.id) ??
				(
					await osApi.osWorkspaces.gadgets.create({
						workspaceId,
						name: chosen.app.name,
						description:
							chosen.app.manifest.description ??
							chosen.description ??
							undefined,
					})
				).gadget;
			created.current.set(chosen.id, gadget);
			const manifest = remapManifestSlots(chosen.app.manifest, slotMap);
			if (projectSlot && projectId) {
				manifest.config = {
					version: 1,
					...manifest.config,
					settings: {
						...asRecord(manifest.config?.settings),
						slot: slotMap.get(projectSlot)!,
						projectId,
						baseUrl: window.location.origin,
					},
				};
			}
			const { gadget: revised } = await osApi.osWorkspaces.gadgets.revise({
				workspaceId,
				gadgetId: gadget.id,
				manifest,
				...(chosen.app.files ? { files: chosen.app.files } : {}),
				expectedRevision: 0,
			});
			return revised;
		},
		onSuccess: (gadget) => {
			client.setQueryData(
				canvasGadgetsQueryOptions(workspaceId).queryKey,
				(current) =>
					current
						? {
								...current,
								items: [
									gadget,
									...current.items.filter((item) => item.id !== gadget.id),
								],
							}
						: undefined,
			);
			void client.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
			void client.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			});
			onCreated(gadget);
			onClose();
		},
	});

	const loading = published.isPending || gallery.isPending || detailsPending;
	const loadFailed = published.isError || gallery.isError;
	const pending = create.isPending;
	const [fromOpenApi, setFromOpenApi] = useState(false);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
		>
			<DialogContent size="xl" showCloseButton={!pending}>
				<DialogHeader>
					<DialogTitle>App gallery</DialogTitle>
					<DialogDescription>
						Add a starter app to this workspace. Choose the sheets or linked
						Work area it should read.
					</DialogDescription>
				</DialogHeader>
				<Button
					variant="outline"
					className="w-fit"
					onClick={() => setFromOpenApi(!fromOpenApi)}
				>
					From OpenAPI
				</Button>
				{fromOpenApi && <CreateOpenApiAppView onClose={onClose} />}
				<div className="flex flex-wrap items-center justify-between gap-3">
					<Text>{hostAgentStarter.description}</Text>
					<Button
						disabled={pending}
						onClick={() => create.mutate(hostAgentStarter)}
					>
						Add Host agent
					</Button>
				</div>
				<WorkDefaultsStarter onClose={onClose} />
				{loadFailed && (
					<LoadError
						title="Starter apps could not be loaded"
						error={published.error ?? gallery.error}
						onRetry={() => {
							if (published.isError) void published.refetch();
							if (gallery.isError) void gallery.refetch();
						}}
						retrying={published.isFetching || gallery.isFetching}
					/>
				)}
				{loading && !loadFailed && <ListSkeleton rows={3} />}
				{!loading && !loadFailed && starters.length === 0 && (
					<Text as="p" role="body" tone="secondary" className="m-0">
						No starter apps are available yet.{" "}
						<Link href="/blueprints">Open Templates</Link> to publish one.
					</Text>
				)}
				{create.isError && (
					<Alert variant="destructive">
						<AlertTitle>App not added</AlertTitle>
						<AlertDescription>{errorMessage(create.error)}</AlertDescription>
					</Alert>
				)}
				{outputs.isError && (
					<LoadError
						title="Sheets could not be loaded"
						error={outputs.error}
						onRetry={() => void outputs.refetch()}
						retrying={outputs.isFetching}
					/>
				)}
				{needsAreas && resources.isError && (
					<LoadError
						title="Linked areas could not be loaded"
						error={resources.error}
						onRetry={() => void resources.refetch()}
						retrying={resources.isFetching}
					/>
				)}
				{starters.length > 0 && (
					<ul
						aria-label="Starter apps"
						className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2"
					>
						{starters.map((starter) => {
							const project = starter.slots.find(
								({ resourceType }) => resourceType === "project",
							);
							const sheetSlots = starter.slots.filter(
								({ resourceType }) => resourceType === "output",
							);
							return (
								<li
									key={starter.id}
									aria-label={starter.name}
									className="flex min-w-0"
								>
									<Card size="sm">
										<CardContent>
											{project ? (
												<div className="grid aspect-[16/10] place-items-center rounded-lg border border-kumo-line bg-kumo-canvas p-4 text-center">
													<Text
														as="p"
														role="body"
														tone="secondary"
														className="m-0"
													>
														Live Work data appears after you add the app.
													</Text>
												</div>
											) : (
												<AppStarterPreview
													app={starter.app}
													workspaceId={workspaceId}
												/>
											)}
										</CardContent>
										<CardHeader>
											<CardTitle>{starter.name}</CardTitle>
											<CardDescription>
												{starter.app.manifest.description ??
													starter.description}
											</CardDescription>
										</CardHeader>
										{starter.slots.length > 0 && (
											<CardContent className="grid gap-3">
												{starter.slots.map(({ slot, label, resourceType }) => {
													const isArea = resourceType === "project";
													return (
														<KumoSelect
															key={slot}
															id={`new-app-${starter.id}-${slot}`}
															label={label}
															value={
																isArea
																	? (areaFor(starter, slot)?.id ?? null)
																	: sheetFor(starter, slot)
															}
															placeholder="Choose a linked Work area"
															items={
																isArea
																	? areas.map((area) => ({
																			value: area.id,
																			label: area.name,
																		}))
																	: [
																			{
																				value: CONNECT_LATER,
																				label: "Connect later",
																			},
																			...sheets.map((sheet) => ({
																				value: sheet.id,
																				label: sheet.title,
																			})),
																		]
															}
															onValueChange={(value) => {
																if (value)
																	setBindings((current) => ({
																		...current,
																		[`${starter.id}:${slot}`]: value,
																	}));
															}}
															disabled={
																pending ||
																(isArea
																	? areas.length === 0 || resources.isError
																	: outputs.isPending || matching)
															}
														/>
													);
												})}
												{project &&
													resources.isSuccess &&
													areas.length === 0 && (
														<Text
															as="p"
															role="label"
															tone="secondary"
															className="m-0"
														>
															Link a Work area in Resources to add this app.
														</Text>
													)}
												{sheetSlots.length > 0 &&
													sheetSlots.every(
														({ slot }) =>
															sheetFor(starter, slot) === CONNECT_LATER,
													) &&
													!outputs.isPending &&
													!matching && (
														<Text
															as="p"
															role="label"
															tone="secondary"
															className="m-0"
														>
															{sheets.length === 0
																? "This workspace has no sheets yet. The app opens without data until a sheet is connected to it."
																: "No sheet here has this app's columns. Pick one, or connect a sheet after adding."}
														</Text>
													)}
											</CardContent>
										)}
										<CardFooter className="mt-auto">
											<Button
												type="button"
												size="sm"
												aria-label={`Add ${starter.name}`}
												loading={pending && create.variables?.id === starter.id}
												disabled={
													pending ||
													(sheetSlots.length > 0 && matching) ||
													Boolean(
														project &&
														(resources.isError ||
															!areaFor(starter, project.slot)),
													)
												}
												onClick={() => create.mutate(starter)}
											>
												Add
											</Button>
										</CardFooter>
									</Card>
								</li>
							);
						})}
					</ul>
				)}
			</DialogContent>
		</Dialog>
	);
}
