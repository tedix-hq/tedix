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
} from "@tedix/api-contract/contracts/os-workspaces";
import { CATALOG_SURFACE_ENTRY } from "@tedix/api-contract/schemas/os-catalog-surface";
import type {
	OsBlueprintDefinition,
	OsGadget,
	OsGadgetManifest,
	OsWorkspaceResource,
} from "@tedix/api-contract/schemas/os-workspaces";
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
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Link } from "@/components/kumo/link";
import { Radio } from "@/components/kumo/radio";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import {
	blueprintDetailQueryOptions,
	blueprintGalleryQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputsQueryOptions,
	osQuery,
	osQueryKeys,
	workspaceResourcesQueryOptions,
} from "@/lib/os-query-options";

/** Templates read for their app definition when the dialog opens, per source. */
const STARTER_SCAN_LIMIT = 25;
/** The slot choice that leaves a sheet to be connected later. */
const CONNECT_LATER = "later";

type SheetSlot = { slot: string; label: string };
export type AppStarter = {
	/** The template's blueprint id, in this organization or in the shared gallery. */
	id: string;
	name: string;
	description: string | null;
	app: OsAppStarterApp;
	slots: SheetSlot[];
};

const isSheetResource = (resource: {
	providerId: string;
	resourceType: string;
}) => resource.providerId === "tedix" && resource.resourceType === "output";

function starterWithSlots(
	template: { id: string; name: string; description: string | null },
	app: OsAppStarterApp,
	declared: SheetSlot[],
): AppStarter {
	const slots = declared.map(({ slot, label }) => ({ slot, label }));
	for (const grant of app.manifest.resourceGrants ?? [])
		if (!slots.some(({ slot }) => slot === grant.slot))
			slots.push({ slot: grant.slot, label: sentence(grant.slot) });
	return {
		id: template.id,
		name: template.name,
		description: template.description,
		app,
		slots,
	};
}

/**
 * A template can start an app inside an existing workspace when it holds
 * exactly one ordinary app whose only outside needs are workspace sheets.
 * Output editors, Work views, and anything that brings skills, connections,
 * policies or provisioning stay out of this list.
 */
export function appStarterFrom(
	blueprint: OsBlueprintWithVisibility,
	definition: OsBlueprintDefinition | undefined,
): AppStarter | null {
	const app = definition ? singleAppStarter(definition) : null;
	if (!definition || !app) return null;
	return starterWithSlots(
		blueprint,
		app,
		definition.requirements?.resources ?? [],
	);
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

/** The template's own slot name when it is free, otherwise the next numbered one. */
export function freeSlot(preferred: string, taken: ReadonlySet<string>) {
	if (!taken.has(preferred)) return preferred;
	for (let suffix = 2; ; suffix += 1) {
		const candidate = `${preferred}_${suffix}`.slice(0, 120);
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

	const [pickedId, setPickedId] = useState<string>();
	const starter = starters.find(({ id }) => id === pickedId) ?? starters[0];
	const [title, setTitle] = useState("");
	const [bindings, setBindings] = useState<Record<string, string>>({});
	const created = useRef<OsGadget | null>(null);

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
			for (const { slot } of chosen.slots) {
				const outputId = bindings[`${chosen.id}:${slot}`];
				const sheet =
					outputId && outputId !== CONNECT_LATER
						? sheets.find((row) => row.id === outputId)
						: undefined;
				const target = sheet ? await bindSheet(sheet, slot) : null;
				const assigned = target ?? freeSlot(slot, taken);
				taken.add(assigned);
				slotMap.set(slot, assigned);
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
				// A sheet made here already has its own slot; reuse it.
				if (row?.status === "active" && row.slot) return row.slot;
				const slot = freeSlot(preferred, taken);
				if (row?.status === "active") {
					await osApi.osWorkspaces.resources.rename({
						workspaceId,
						resourceId: row.id,
						slot,
						expectedUpdatedAt: row.updatedAt,
					});
					return slot;
				}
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

			const name = title.trim() || chosen.app.name;
			const gadget =
				created.current?.workspaceId === workspaceId
					? created.current
					: (
							await osApi.osWorkspaces.gadgets.create({
								workspaceId,
								name,
								description:
									chosen.app.manifest.description ??
									chosen.description ??
									undefined,
							})
						).gadget;
			created.current = gadget;
			const { gadget: revised } = await osApi.osWorkspaces.gadgets.revise({
				workspaceId,
				gadgetId: gadget.id,
				manifest: remapManifestSlots(chosen.app.manifest, slotMap),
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
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
		>
			<DialogContent showCloseButton={!pending}>
				<DialogHeader>
					<DialogTitle>New app</DialogTitle>
					<DialogDescription>
						Start from a published template. The app reads the sheets you
						connect here, and you can change it afterwards.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={(event) => {
						event.preventDefault();
						if (starter && !pending) create.mutate(starter);
					}}
				>
					{loadFailed && (
						<LoadError
							title="Templates could not be loaded"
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
							No app templates are available yet.{" "}
							<Link href="/blueprints">Open Templates</Link> to publish one.
						</Text>
					)}
					{starter && (
						<>
							<div className="grid gap-2">
								<Label htmlFor="new-app-title">Title</Label>
								<Input
									id="new-app-title"
									aria-label="Title"
									value={title}
									onChange={(event) => setTitle(event.target.value)}
									placeholder={starter.app.name}
									maxLength={120}
									disabled={pending}
									autoFocus
								/>
							</div>
							<Radio.Group
								legend="Template"
								appearance="card"
								value={starter.id}
								onValueChange={(id) => setPickedId(String(id))}
								disabled={pending}
							>
								{starters.map((option) => (
									<Radio.Item
										key={option.id}
										value={option.id}
										label={option.name}
										description={
											option.app.manifest.description ??
											option.description ??
											undefined
										}
									/>
								))}
							</Radio.Group>
							{starter.slots.length > 0 && (
								<div className="grid gap-3">
									{starter.slots.map(({ slot, label }) => {
										const key = `${starter.id}:${slot}`;
										return (
											<KumoSelect
												key={key}
												id={`new-app-${slot}`}
												label={label}
												value={bindings[key] ?? CONNECT_LATER}
												items={[
													{ value: CONNECT_LATER, label: "Connect later" },
													...sheets.map((sheet) => ({
														value: sheet.id,
														label: sheet.title,
													})),
												]}
												onValueChange={(value) => {
													if (value)
														setBindings((current) => ({
															...current,
															[key]: value,
														}));
												}}
												disabled={pending || outputs.isPending}
											/>
										);
									})}
									{outputs.isSuccess && sheets.length === 0 && (
										<Text as="p" role="label" tone="secondary" className="m-0">
											This workspace has no sheets yet. The app opens without
											data until a sheet is connected to it.
										</Text>
									)}
									{outputs.isError && (
										<LoadError
											title="Sheets could not be loaded"
											error={outputs.error}
											onRetry={() => void outputs.refetch()}
											retrying={outputs.isFetching}
										/>
									)}
								</div>
							)}
						</>
					)}
					{create.isError && (
						<Alert variant="destructive">
							<AlertTitle>App not created</AlertTitle>
							<AlertDescription>{create.error.message}</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							disabled={pending}
							onClick={onClose}
						>
							Cancel
						</Button>
						<Button type="submit" loading={pending} disabled={!starter}>
							Create app
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
