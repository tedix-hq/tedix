import { useInfiniteQuery } from "@tanstack/react-query";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { goalEpicListQueryOptions } from "@/lib/query-options/work";

export function WorkGroupSelect({
	value,
	onChange,
}: {
	value?: string;
	onChange: (group: string | undefined) => void;
}) {
	const groups = useInfiniteQuery(goalEpicListQueryOptions());
	const rows = groups.data?.pages.flatMap((page) => page.data) ?? [];
	const selectedId = value && value !== "none" ? value : undefined;
	const labels = new Map([
		["all", "All work groups"],
		["none", "No work group"],
		...rows.map((row) => [row.id, row.title] as const),
	]);
	if (selectedId && !labels.has(selectedId)) {
		labels.set(selectedId, "Selected work group");
	}
	if (groups.isPending || groups.isFetchingNextPage) {
		labels.set("loading", "Loading work groups…");
	} else if (groups.isError) {
		labels.set("retry", "Couldn’t load work groups. Retry");
	} else if (groups.hasNextPage) {
		labels.set("more", "Load more groups");
	}
	return (
		<Select
			value={value ?? "all"}
			items={Object.fromEntries(labels)}
			onValueChange={(next) => {
				if (next === "retry") {
					void (groups.isFetchNextPageError
						? groups.fetchNextPage()
						: groups.refetch());
				} else if (next === "more") {
					void groups.fetchNextPage();
				} else {
					onChange(next && next !== "all" ? next : undefined);
				}
			}}
		>
			<SelectTrigger aria-label="Work group" className="w-full sm:w-48">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{Array.from(labels, ([id, label]) => (
					<SelectItem key={id} value={id} disabled={id === "loading"}>
						{label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
