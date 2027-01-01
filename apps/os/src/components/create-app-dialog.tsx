import { workspaceCreationError } from "./workspace-creation-error";
import { WorkDefaultsStarter } from "@/components/work-defaults-starter";
import { useRef, useState } from "react";
import {
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import { projectWorkbookSheetRows } from "@tedix/api-contract/utils/catalog-sheet-rows";
import {
	isLinkedArea,
	starterPrivateOutputSlots,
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
import { SearchInput } from "@/components/kumo/search-input";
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
	starterDescription,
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
	const sampleSheets = useRef(new Map<string, OsOutput>());
	const sampleSends = useRef(new Map<string, ReturnType<typeof sendKeys>>());
	const hostApp = useRef<OsGadget | undefined>(undefined);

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
			if (!chosen.from) {
				const gadget =
					hostApp.current ??
					(
						await osApi.osWorkspaces.gadgets.create({
							workspaceId,
							name: chosen.app.name,
							description: chosen.description ?? undefined,
						})
					).gadget;
				hostApp.current = gadget;
				return (
					await osApi.osWorkspaces.gadgets.revise({
						workspaceId,
						gadgetId: gadget.id,
						manifest: chosen.app.manifest,
						expectedRevision: 0,
					})
				).gadget;
			}
			const project = chosen.slots.find(
				({ resourceType }) => resourceType === "project",
			);
			const privateSlots = starterPrivateOutputSlots(chosen.app.manifest);
			const selected: Record<string, string> = {};
			for (const { slot, label, resourceType } of chosen.slots) {
				if (resourceType !== "output" || privateSlots.includes(slot)) continue;
				const choice = sheetFor(chosen, slot);
				if (choice === SAMPLE_SHEET)
					selected[slot] = (await sampleSheet(chosen, slot, label)).id;
				else if (choice !== CONNECT_LATER) selected[slot] = choice;
			}
			const { gadget } = await osApi.osWorkspaces.gadgets.addTemplate({
				workspaceId,
				blueprintId: chosen.id,
				from: chosen.from,
				sheets: selected,
				areaResourceId: project ? areaFor(chosen, project.slot)?.id : undefined,
			});
			return gadget;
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
	const [search, setSearch] = useState("");
	const query = search.trim().toLocaleLowerCase();
	const visibleStarters = starters.filter((starter) =>
		[starter.name, starter.app.name, starterDescription(starter)].some(
			(value) => value?.toLocaleLowerCase().includes(query),
		),
	);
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
						Find an app and add it to this workspace. Some apps ask you to
						choose a sheet or a linked Work area first.
					</DialogDescription>
				</DialogHeader>
				{starters.length > 0 && (
					<SearchInput
						aria-label="Search workspace apps"
						placeholder="Search workspace apps…"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
				)}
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
				{!loading &&
					!loadFailed &&
					starters.length > 0 &&
					visibleStarters.length === 0 && (
						<Text
							as="p"
							role="body"
							tone="secondary"
							className="m-0"
							aria-live="polite"
						>
							No workspace apps match. Try a shorter search or clear it to see
							all apps.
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
				{visibleStarters.length > 0 && (
					<ul
						aria-label="Starter apps"
						className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2"
					>
						{visibleStarters.map((starter) => {
							const project = starter.slots.find(
								({ resourceType }) => resourceType === "project",
							);
							const columns = starterSlotColumns(starter.app.manifest);
							const privateSlots = starterPrivateOutputSlots(
								starter.app.manifest,
							);
							const sheetSlots = starter.slots.filter(
								({ slot, resourceType }) =>
									resourceType === "output" && !privateSlots.includes(slot),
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
												{starterDescription(starter)}
											</CardDescription>
										</CardHeader>
										{starter.slots.length > 0 && (
											<CardContent className="grid gap-3">
												{starter.slots.map(({ slot, label, resourceType }) => {
													if (privateSlots.includes(slot))
														return (
															<Text key={slot} role="label">
																Creates a new {label.toLowerCase()} sheet.
															</Text>
														);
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
