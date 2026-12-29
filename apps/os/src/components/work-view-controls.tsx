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
	const { query, save } = useOsPreferences();
	const [name, setName] = useState("");
	const [open, setOpen] = useState(false);
	const preferences = query.data?.preferences;
	const views = preferences?.workViews ?? [];
	const changeScope = (next: Partial<WorkHomeSearch>) =>
		navigate({
			...search,
			...next,
			plan: undefined,
			proposal: undefined,
			approval: undefined,
		});
	const saveView = () => {
		const trimmed = name.trim();
		if (!preferences || !trimmed || views.length >= 30 || save.isPending)
			return;
		save.mutate(
			{
				...preferences,
				workViews: [
					...views,
					{
						id: crypto.randomUUID(),
						name: trimmed,
						search: workHomeSearch(search),
					},
				],
			},
			{ onSuccess: () => setName("") },
		);
	};
	return (
		<div
			aria-label="Work view controls"
			role="group"
			className="flex min-w-0 flex-wrap items-center gap-2"
		>
			{search.tab !== "insights" && (
				<>
					<WorkGroupSelect
						value={search.group}
						onChange={(group) => changeScope({ group })}
					/>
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
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger render={<Button variant="outline" />}>
					Views
				</PopoverTrigger>
				<PopoverContent align="start" className="grid w-80 gap-3 p-3">
					<Button
						variant="ghost"
						className="justify-start"
						onClick={async () => {
							if (
								await copyText(
									new URL(workHref(search), window.location.origin).href,
								)
							) {
								toast.success("View link copied");
								setOpen(false);
							} else {
								toast.warning("Copy the view link from the address bar");
							}
						}}
					>
						Copy view link
					</Button>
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
											navigate(workHomeSearch(view.search));
											setOpen(false);
										}}
									>
										<span className="truncate">{view.name}</span>
									</Button>
									<Button
										variant="ghost"
										size="sm"
										aria-label={`Remove saved view ${view.name}`}
										disabled={save.isPending}
										onClick={() => {
											if (preferences)
												save.mutate({
													...preferences,
													workViews: views.filter((row) => row.id !== view.id),
												});
										}}
									>
										Remove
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
							label="View name"
							value={name}
							onChange={(event) => setName(event.target.value)}
							maxLength={80}
						/>
						<Button
							type="submit"
							disabled={
								!preferences ||
								!name.trim() ||
								views.length >= 30 ||
								save.isPending
							}
							loading={save.isPending}
						>
							Save current view
						</Button>
					</form>
					{views.length >= 30 ? (
						<Text tone="secondary">Remove a saved view to make room.</Text>
					) : null}
					{query.isError ? (
						<div className="flex items-center justify-between gap-2">
							<Text role="caption" tone="secondary" aria-live="polite">
								Saved views could not be loaded.
							</Text>
							<Button
								variant="outline"
								size="sm"
								loading={query.isFetching}
								onClick={() => void query.refetch()}
							>
								Try again
							</Button>
						</div>
					) : null}
					{save.isError ? (
						<Text role="caption" tone="secondary" aria-live="polite">
							{errorMessage(
								save.error,
								"The change could not be saved. Try again.",
							)}
						</Text>
					) : null}
				</PopoverContent>
			</Popover>
		</div>
	);
}
