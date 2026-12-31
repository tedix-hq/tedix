import { germanCopy } from "@/shared/os-copy-de";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { errorMessage } from "@/lib/orpc-error";
import { useOsPreferences } from "@/lib/use-os-preferences";
import {
	workHomeSearch,
	workHref,
	type WorkHomeSearch,
} from "@/lib/work-home-search";
import { WorkGroupSelect } from "./work-group-select";
import { TitleSearch } from "./work-item-filter-controls";

export function WorkViewControls({
	search,
	navigate,
}: {
	search: WorkHomeSearch;
	navigate: (search: WorkHomeSearch) => void;
}) {
	const changeScope = (next: Partial<WorkHomeSearch>) =>
		navigate({
			...search,
			...next,
			plan: undefined,
			proposal: undefined,
			approval: undefined,
		});
	return (
		<div
			aria-label={germanCopy(
				"Work view controls",
				"Ansichtsoptionen für Aufgaben",
			)}
			role="group"
			className="flex min-w-0 flex-wrap items-center gap-2"
		>
			{search.tab !== "insights" && (
				<>
					<div
						className={
							search.tab === "planned" && !search.plan
								? "hidden sm:contents"
								: "contents"
						}
					>
						<WorkGroupSelect
							value={search.group}
							onChange={(group) => changeScope({ group })}
						/>
					</div>
					<div className="min-w-0 flex-1 sm:w-44 sm:flex-none">
						<TitleSearch
							includeReason={
								search.tab === "in-progress" && search.show === "stuck"
							}
							value={search.q}
							onChange={(q) => changeScope({ q })}
						/>
					</div>
				</>
			)}
			<SavedWorkViews
				search={workHomeSearch(search)}
				onRestore={(saved) => navigate(workHomeSearch(saved))}
				href={workHref(search)}
			/>
		</div>
	);
}

export function SavedWorkViews({
	search,
	onRestore,
	workspaceId,
	href,
}: {
	search: Record<string, string>;
	onRestore: (search: Record<string, string>) => void;
	workspaceId?: string;
	href?: string;
}) {
	const { query, save } = useOsPreferences();
	const [name, setName] = useState("");
	const [open, setOpen] = useState(false);
	const preferences = query.data?.preferences;
	const allViews = preferences?.workViews ?? [];
	const views = allViews.filter(
		(view) => view.search.workspaceId === workspaceId,
	);
	const saveView = () => {
		const trimmed = name.trim();
		if (!preferences || !trimmed || allViews.length >= 30 || save.isPending)
			return;
		save.mutate(
			{
				...preferences,
				workViews: [
					...allViews,
					{
						id: crypto.randomUUID(),
						name: trimmed,
						search: workspaceId ? { ...search, workspaceId } : search,
					},
				],
			},
			{ onSuccess: () => setName("") },
		);
	};
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger render={<Button variant="outline" />}>
				{germanCopy("Views", "Ansichten")}
			</PopoverTrigger>
			<PopoverContent
				align="start"
				className="grid w-80 max-w-[calc(100vw-2rem)] gap-3 p-3"
			>
				{href && (
					<Button
						variant="ghost"
						className="justify-start"
						onClick={async () => {
							if (await copyText(new URL(href, window.location.origin).href)) {
								toast.success(
									germanCopy("View link copied", "Ansichtslink kopiert"),
								);
								setOpen(false);
							} else {
								toast.warning(
									germanCopy(
										"Copy the view link from the address bar",
										"Kopiere den Ansichtslink aus der Adressleiste",
									),
								);
							}
						}}
					>
						{germanCopy("Copy view link", "Ansichtslink kopieren")}
					</Button>
				)}
				{views.length > 0 ? (
					<ul className="grid max-h-64 gap-1 overflow-y-auto">
						{views.map((view) => (
							<li
								key={view.id}
								className="flex min-w-0 items-center justify-between gap-2"
							>
								<Button
									variant="ghost"
									className="min-w-0"
									onClick={() => {
										onRestore(view.search);
										setOpen(false);
									}}
								>
									<span className="truncate">{view.name}</span>
								</Button>
								<Button
									variant="ghost"
									size="sm"
									aria-label={germanCopy(
										`Remove saved view ${view.name}`,
										`Gespeicherte Ansicht „${view.name}“ entfernen`,
									)}
									disabled={save.isPending}
									onClick={() => {
										if (preferences)
											save.mutate({
												...preferences,
												workViews: allViews.filter((row) => row.id !== view.id),
											});
									}}
								>
									{germanCopy("Remove", "Entfernen")}
								</Button>
							</li>
						))}
					</ul>
				) : null}
				<form
					className="grid gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						saveView();
					}}
				>
					<Input
						label={germanCopy("View name", "Name der Ansicht")}
						value={name}
						onChange={(event) => setName(event.target.value)}
						maxLength={80}
					/>
					<Button
						type="submit"
						disabled={
							!preferences ||
							!name.trim() ||
							allViews.length >= 30 ||
							save.isPending
						}
						loading={save.isPending}
					>
						{germanCopy("Save current view", "Aktuelle Ansicht speichern")}
					</Button>
				</form>
				{allViews.length >= 30 ? (
					<Text tone="secondary">
						{germanCopy(
							"Remove a saved view to make room.",
							"Entferne eine gespeicherte Ansicht, um Platz zu schaffen.",
						)}
					</Text>
				) : null}
				{query.isError ? (
					<div className="flex items-center justify-between gap-2">
						<Text role="caption" tone="secondary" aria-live="polite">
							{germanCopy(
								"Saved views could not be loaded.",
								"Gespeicherte Ansichten konnten nicht geladen werden.",
							)}
						</Text>
						<Button
							variant="outline"
							size="sm"
							loading={query.isFetching}
							onClick={() => void query.refetch()}
						>
							{germanCopy("Try again", "Erneut versuchen")}
						</Button>
					</div>
				) : null}
				{save.isError ? (
					<Text role="caption" tone="secondary" aria-live="polite">
						{errorMessage(
							save.error,
							germanCopy(
								"The change could not be saved. Try again.",
								"Die Änderung konnte nicht gespeichert werden. Versuche es erneut.",
							),
						)}
					</Text>
				) : null}
			</PopoverContent>
		</Popover>
	);
}
