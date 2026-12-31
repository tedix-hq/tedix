import { workspaceCreationError } from "./workspace-creation-error";
import { WorkDefaultsStarter } from "@/components/work-defaults-starter";
import { useRef, useState } from "react";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import { projectWorkbookSheetRows } from "@tedix/api-contract/utils/catalog-sheet-rows";
import {
	freeSlot,
	isLinkedArea,
	isSheetLink,
	remapManifestSlots,
	withProjectSlot,
} from "@tedix/api-contract/utils/os-app-starter-slots";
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
import { sendKeys } from "@/lib/send-key";
import { osApi } from "@/lib/api";
import {
	starterSampleSheet,
	starterSlotColumns,
} from "@tedix/api-contract/utils/os-app-starter-columns";
import {
	blueprintDetailQueryOptions,
	blueprintGalleryQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { suggestedSheets } from "./create-app-slots";
import {
	appStarterFrom,
	galleryAppStarter,
	hostAgentStarter,
	ownTemplateIds,
	starterOrder,
	type AppStarter,
} from "./create-app-starters";

/** Templates read for their app definition when the dialog opens, per source. */
const STARTER_SCAN_LIMIT = 25;
/** The slot choice that makes a sheet with the app's columns and sample rows. */
const SAMPLE_SHEET = "sample";
/** The slot choice for an app that does not say which columns it reads. */
const CONNECT_LATER = "later";
/** Workspace sheets whose column headers are read to suggest a sheet per slot. */
const SHEET_MATCH_LIMIT = 12;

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
		(starterSlotColumns(starter.app.manifest).has(slot)
			? SAMPLE_SHEET
			: CONNECT_LATER);
	const areaFor = (starter: AppStarter, slot: string) => {
		const selected = bindings[`${starter.id}:${slot}`];
		return selected
			? areas.find((area) => area.id === selected)
			: areas.length === 1
				? areas[0]
				: undefined;
	};
	const created = useRef(new Map<string, OsGadget>());
	const sampleSheets = useRef(new Map<string, OsOutput>());
	const sampleSends = useRef(new Map<string, ReturnType<typeof sendKeys>>());

	// A retry reuses the sheet an earlier try made.
	const sampleSheet = async (
		starter: AppStarter,
		slot: string,
		label: string,
	) => {
		const key = `${starter.id}:${slot}`;
		let sends = sampleSends.current.get(key);
		if (!sends) sampleSends.current.set(key, (sends = sendKeys()));
		const made =
			sampleSheets.current.get(key) ??
			(
				await osApi.osWorkspaces.outputs.create(
					sends.keyed({
						workspaceId,
						kind: "sheet" as const,
						title: `${label} (sample)`,
						content: starterSampleSheet(
							starterSlotColumns(starter.app.manifest).get(slot) ?? [],
							new Date(),
						),
					}),
				)
			).output;
		sampleSheets.current.set(key, made);
		return made;
	};

	const create = useMutation({
		mutationFn: async (chosen: AppStarter) => {
			// A new file is connected to its workspace as it is made, so the
			// sample sheets come before the list of what is connected.
			const samples = new Map<string, OsOutput>();
			for (const { slot, label, resourceType } of chosen.slots)
				if (
					resourceType === "output" &&
					sheetFor(chosen, slot) === SAMPLE_SHEET
				)
					samples.set(slot, await sampleSheet(chosen, slot, label));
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
				const sheet =
					samples.get(slot) ??
					sheets.find((row) => row.id === sheetFor(chosen, slot));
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
				const row = existing.items.find((candidate: OsWorkspaceResource) =>
					isSheetLink(candidate, sheet.id),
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
			const remapped = remapManifestSlots(chosen.app.manifest, slotMap);
			const manifest =
				projectSlot && projectId
					? withProjectSlot(remapped, {
							slot: slotMap.get(projectSlot)!,
							projectId,
							baseUrl: window.location.origin,
						})
					: remapped;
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
			void client.invalidateQueries({ queryKey: osQueryKeys.outputs() });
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
						<AlertDescription>
							{workspaceCreationError(create.error)}
						</AlertDescription>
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
							const columns = starterSlotColumns(starter.app.manifest);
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
																			columns.has(slot)
																				? {
																						value: SAMPLE_SHEET,
																						label: "New sheet with sample rows",
																					}
																				: {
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
													sheetSlots.some(
														({ slot }) =>
															sheetFor(starter, slot) === SAMPLE_SHEET,
													) &&
													!outputs.isPending &&
													!matching && (
														<Text
															as="p"
															role="label"
															tone="secondary"
															className="m-0"
														>
															The app opens with made-up rows. Replace them in
															the sheet and the app follows.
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
