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
import type { AppStarterSummary } from "@tedix/api-contract/schemas/os-blueprint-management";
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
import { KumoSelect } from "@/components/kumo/select";
import { SearchInput } from "@/components/kumo/search-input";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { sendKeys } from "@/lib/send-key";
import {
	appStarterSample,
	appStarterSampleSheet,
} from "@/lib/app-starter-sample";
import { osApi } from "@/lib/api";
import {
	starterSampleSheet,
	starterSlotColumns,
} from "@tedix/api-contract/utils/os-app-starter-columns";
import {
	blueprintDetailQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { BUILTIN_APP_STARTERS } from "@/lib/builtin-app-starters";
import { germanCopy } from "@/shared/os-copy-de";
import { hasWords } from "@tedix/api-contract/utils/search-words";
import { addRequestForm, NEW_REQUEST_SHEET } from "./add-request-form";
import { suggestedSheets } from "./create-app-slots";
import {
	appStarterFrom,
	bookingsStarter,
	galleryAppStarter,
	goalCheckInStarter,
	hostAgentStarter,
	quarterCloseStarter,
	requestFormStarter,
	starterDescription,
	teamVoteStarter,
	type AppStarter,
} from "./create-app-starters";
import {
	matchAppStarters,
	useAppStarterCatalog,
} from "./use-app-starter-catalog";

const STARTER_DISPLAY_PAGE_SIZE = 6;
/** The slot choice that makes a sheet with the app's columns and sample rows. */
const SAMPLE_SHEET = "sample";
/** The slot choice that leaves the app's sheet unbound. */
const CONNECT_LATER = "later";
/** Workspace sheets whose column headers are read to suggest a sheet per slot. */
const SHEET_MATCH_LIMIT = 12;

export function CreateAppDialog({
	workspaceId,
	workspaceName,
	initialStarter,
	onCreated,
	onClose,
}: {
	workspaceId: string;
	workspaceName?: string;
	initialStarter?: AppStarterSummary;
	onCreated: (gadget: OsGadget) => void;
	onClose: () => void;
}) {
	const client = useQueryClient();
	// A built-in app is a row of this dialog, not a template with a preview.
	const builtin = BUILTIN_APP_STARTERS.find(
		({ id }) => id === initialStarter?.id,
	);
	const [selected, setSelected] = useState(
		builtin ? undefined : initialStarter,
	);
	const [search, setSearch] = useState(builtin?.name ?? "");
	const [limit, setLimit] = useState(STARTER_DISPLAY_PAGE_SIZE);
	const catalog = useAppStarterCatalog(!selected);
	const matches = selected
		? [selected]
		: catalog.loading
			? []
			: matchAppStarters(catalog.starters, search);
	const shown = matches.slice(0, limit);
	const details = useQueries({
		queries: shown.map(({ id, from }) =>
			from === "organization"
				? {
						...blueprintDetailQueryOptions(id),
						select: ({ blueprint, currentRevision }) =>
							blueprint.status === "published"
								? appStarterFrom(blueprint, currentRevision?.definition)
								: null,
					}
				: {
						...osQuery.osWorkspaces.blueprints.galleryStarter.queryOptions({
							input: { blueprintId: id },
						}),
						select: ({ starter }) => galleryAppStarter(starter),
					},
		),
	});
	const starters = details.flatMap(({ data }) => (data ? [data] : []));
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
	const previewSheets = new Map(
		starters.map(({ id, app }) => [id, appStarterSample(app.files)?.sheets]),
	);
	const previewSheet = (starter: AppStarter, slot: string) => {
		const sheets = previewSheets.get(starter.id);
		return sheets && Object.hasOwn(sheets, slot) ? sheets[slot] : undefined;
	};
	const sheetFor = (starter: AppStarter, slot: string) =>
		bindings[`${starter.id}:${slot}`] ??
		suggestions.get(starter.id)?.get(slot) ??
		(!previewSheet(starter, slot) &&
		starterSlotColumns(starter.app.manifest).has(slot)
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

	// A retry reuses the sheet an earlier try made.
	const sampleSheet = async (
		starter: AppStarter,
		slot: string,
		label: string,
	) => {
		const key = `${starter.id}:${slot}`;
		const sample = previewSheet(starter, slot);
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
						content: sample
							? appStarterSampleSheet(sample)
							: starterSampleSheet(
									starterSlotColumns(starter.app.manifest).get(slot) ?? [],
									new Date(),
								),
					}),
				)
			).output;
		sampleSheets.current.set(key, made);
		return made;
	};

	const [requestSheet, setRequestSheet] = useState(NEW_REQUEST_SHEET);
	const requestForm = useRef<Parameters<typeof addRequestForm>[2]>({});

	const create = useMutation({
		mutationFn: async (chosen: AppStarter) => {
			// A workspace can hold several request forms, each under its own name.
			if (chosen === requestFormStarter)
				return {
					gadget: await addRequestForm(
						workspaceId,
						sheets.find((sheet) => sheet.id === requestSheet),
						requestForm.current,
					),
					added: true,
				};
			// A workspace holds one app of each name: adding it again opens it.
			const { items } = await osApi.osWorkspaces.gadgets.list({
				workspaceId,
				limit: 200,
			});
			const sameName = items.find((app) => app.name === chosen.app.name);
			if (sameName?.status === "archived")
				throw new Error(
					`“${sameName.name}” is archived in this workspace. Restore it from Archived apps to use it again.`,
				);
			if (sameName?.currentRevisionId)
				return { gadget: sameName, added: false };
			if (!chosen.from) {
				// An earlier try may have made the app without its first version.
				const gadget =
					sameName ??
					(
						await osApi.osWorkspaces.gadgets.create({
							workspaceId,
							name: chosen.app.name,
							description: chosen.description ?? undefined,
						})
					).gadget;
				const revised = await osApi.osWorkspaces.gadgets.revise({
					workspaceId,
					gadgetId: gadget.id,
					manifest: chosen.app.manifest,
					files: chosen.app.files,
					expectedRevision: 0,
				});
				return { gadget: revised.gadget, added: true };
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
			return { gadget, added: true };
		},
		onSuccess: ({ gadget, added }) => {
			if (!added)
				toast.info(
					`“${gadget.name}” is already in this workspace, so it was opened.`,
				);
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

	const loading =
		(!selected && catalog.loading) ||
		details.some((detail) => detail.isPending);
	const catalogFailed = !selected && catalog.query.isError;
	const failedDetails = details.filter(
		(detail) => detail.isError || detail.data === null,
	);
	const pending = create.isPending;
	const [fromOpenApi, setFromOpenApi] = useState(false);
	const searched = !!search.trim();
	const found = new Set(
		matchAppStarters([...BUILTIN_APP_STARTERS], search).map(({ id }) => id),
	);
	// The apps that ship with Tedix. A search matches their everyday words and
	// their English and German descriptions, so either language finds them.
	const builtIns = selected
		? []
		: [
				[
					hostAgentStarter,
					"See when agents start work, which tools they use and how providers are performing.",
					"Sehen, wann Agenten arbeiten, welche Werkzeuge sie nutzen und wie die Anbieter abschneiden.",
					"",
				] as const,
				[
					goalCheckInStarter,
					goalCheckInStarter.description ?? "",
					"Aktive Ziele gegen ihre Pläne prüfen und datierte Messwerte mit Quelle eintragen.",
					"weekly-goal-check-in",
				] as const,
				[
					quarterCloseStarter,
					quarterCloseStarter.description ?? "",
					"Ein Quartal mit gespeicherter Scorecard abschließen: Zielwerte, Endstände und was weiterläuft.",
					"quarter-close",
				] as const,
				[
					bookingsStarter,
					bookingsStarter.description ?? "",
					"Gemeinsame Räume, Fahrzeuge oder Kameras buchen, nie zweimal zur selben Zeit.",
					"bookings",
				] as const,
				[
					teamVoteStarter,
					teamVoteStarter.description ?? "",
					"Eine Abstimmung mit 2 bis 6 Antworten starten und das Ergebnis als Entscheidung behalten.",
					"team-vote",
				] as const,
				[
					requestFormStarter,
					requestFormStarter.description ?? "",
					"Anfragen von Personen ohne Konto sammeln. Jede Antwort wird eine Zeile in deiner Tabelle.",
					"request-form",
				] as const,
			].filter(
				([starter, english, german, key]) =>
					!searched ||
					found.has(key) ||
					hasWords(`${starter.name} ${english} ${german}`, search.trim()),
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
					<DialogTitle>
						{germanCopy("Workspace apps", "Apps im Arbeitsbereich")}
					</DialogTitle>
					<DialogDescription>
						{workspaceName
							? germanCopy(
									`Preview and add apps to ${workspaceName}.`,
									`Apps ansehen und zu ${workspaceName} hinzufügen.`,
								)
							: germanCopy(
									"Preview and add apps to this workspace.",
									"Apps ansehen und zu diesem Arbeitsbereich hinzufügen.",
								)}
					</DialogDescription>
				</DialogHeader>
				{selected ? (
					<Button
						variant="outline"
						className="w-fit"
						disabled={pending}
						onClick={() => setSelected(undefined)}
					>
						{germanCopy("Browse all workspace apps", "Alle Apps ansehen")}
					</Button>
				) : (
					<SearchInput
						aria-label={germanCopy("Search workspace apps", "Apps suchen")}
						placeholder={germanCopy(
							"Search by name or what you want to do",
							"Nach Name oder Vorhaben suchen",
						)}
						value={search}
						onChange={(event) => {
							setSearch(event.target.value);
							setLimit(STARTER_DISPLAY_PAGE_SIZE);
						}}
					/>
				)}
				{!selected && builtIns.length > 0 && (
					<ul
						aria-label={germanCopy("Apps from Tedix", "Apps von Tedix")}
						className="m-0 grid list-none gap-4 p-0"
					>
						{builtIns.map(([starter, english, german]) => (
							<li
								key={starter.id}
								aria-label={starter.name}
								className="flex flex-wrap items-end justify-between gap-3"
							>
								<div className="grid min-w-0 flex-[1_1_16rem] gap-1">
									<Text weight="semibold">{starter.name}</Text>
									<Text>{germanCopy(english, german)}</Text>
									{starter === requestFormStarter && (
										<KumoSelect
											id="new-app-request-form-sheet"
											label={germanCopy("Answers go to", "Antworten gehen in")}
											value={requestSheet}
											items={[
												{
													value: NEW_REQUEST_SHEET,
													label: germanCopy("A new sheet", "Eine neue Tabelle"),
												},
												...sheets.map((sheet) => ({
													value: sheet.id,
													label: sheet.title,
												})),
											]}
											onValueChange={(value) => {
												if (value) setRequestSheet(value);
											}}
										/>
									)}
								</div>
								<Button
									aria-label={germanCopy(
										`Add ${starter.name}`,
										`${starter.name} hinzufügen`,
									)}
									loading={pending && create.variables?.id === starter.id}
									disabled={pending}
									onClick={() => create.mutate(starter)}
								>
									{germanCopy("Add", "Hinzufügen")}
								</Button>
							</li>
						))}
					</ul>
				)}
				{!selected && !search.trim() && (
					<>
						<Button
							variant="outline"
							className="w-fit"
							onClick={() => setFromOpenApi(!fromOpenApi)}
						>
							{germanCopy("From OpenAPI", "Aus OpenAPI")}
						</Button>
						{fromOpenApi && <CreateOpenApiAppView onClose={onClose} />}
						<WorkDefaultsStarter onClose={onClose} />
					</>
				)}
				{catalogFailed && (
					<LoadError
						title="Some workspace apps could not be loaded"
						error={catalog.query.error}
						onRetry={() =>
							void (catalog.query.isFetchNextPageError
								? catalog.query.fetchNextPage()
								: catalog.query.refetch())
						}
						retrying={catalog.query.isFetching}
					/>
				)}
				{failedDetails.length > 0 && (
					<LoadError
						title="Some app previews are unavailable"
						error={failedDetails.find((detail) => detail.error)?.error}
						onRetry={() =>
							failedDetails.forEach((detail) => void detail.refetch())
						}
						retrying={failedDetails.some((detail) => detail.isFetching)}
					/>
				)}
				{loading && <ListSkeleton rows={3} />}
				{!loading &&
					!catalogFailed &&
					builtIns.length === 0 &&
					matches.length === 0 && (
						<Text
							as="p"
							role="body"
							tone="secondary"
							className="m-0"
							aria-live="polite"
						>
							{germanCopy(
								"No workspace apps match. Try a shorter search or clear it to see all apps.",
								"Keine passende App. Suche kürzer oder leere die Suche, um alle Apps zu sehen.",
							)}
						</Text>
					)}
				{create.isError && (
					<Alert variant="destructive">
						<AlertTitle>
							{germanCopy("App not added", "App nicht hinzugefügt")}
						</AlertTitle>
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
												<AppStarterPreview app={starter.app} />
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
																{germanCopy(
																	`Creates a new ${label.toLowerCase()} sheet.`,
																	`Legt eine neue Tabelle „${label}“ an.`,
																)}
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
																			...(columns.has(slot) ||
																			previewSheet(starter, slot)
																				? [
																						{
																							value: SAMPLE_SHEET,
																							label: germanCopy(
																								"New sheet with sample rows",
																								"Neue Tabelle mit Beispielzeilen",
																							),
																						},
																					]
																				: []),
																			{
																				value: CONNECT_LATER,
																				label: germanCopy(
																					"Connect later",
																					"Später verbinden",
																				),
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
															{germanCopy(
																"Link a Work area in Resources to add this app.",
																"Verknüpfe unter Ressourcen einen Aufgabenbereich, um diese App hinzuzufügen.",
															)}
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
															{germanCopy(
																"The app opens with made-up rows. Replace them in the sheet and the app follows.",
																"Die App startet mit erfundenen Zeilen. Ersetze sie in der Tabelle, die App folgt.",
															)}
														</Text>
													)}
											</CardContent>
										)}
										<CardFooter className="mt-auto">
											<Button
												type="button"
												size="sm"
												aria-label={germanCopy(
													`Add ${starter.name}`,
													`${starter.name} hinzufügen`,
												)}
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
												{germanCopy("Add", "Hinzufügen")}
											</Button>
										</CardFooter>
									</Card>
								</li>
							);
						})}
					</ul>
				)}
				{matches.length > limit && (
					<Button
						variant="outline"
						className="w-fit"
						onClick={() => setLimit(limit + STARTER_DISPLAY_PAGE_SIZE)}
					>
						Show more workspace apps
					</Button>
				)}
			</DialogContent>
		</Dialog>
	);
}
