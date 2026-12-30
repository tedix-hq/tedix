import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuEmpty,
	DropdownMenuFilterInput,
	DropdownMenuFilterProvider,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuList,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import type { FileSort } from "@/components/outputs-labels";
import type { OsOutputMaker } from "@tedix/api-contract/schemas/os-workspaces";
import {
	ArrowsDownUp,
	CaretDown,
	ShareNetwork,
	User,
} from "@phosphor-icons/react";

type SharingScope = "all" | "mine" | "organization";
export type ScopeFilter = SharingScope | OsOutputMaker;

const SCOPE_LABELS: Record<SharingScope, string> = {
	all: "Yours and shared",
	mine: "Created by you",
	organization: "Shared in team",
};

const MAKER_KIND = { user: "Person", tedi: "Tedi", external_agent: "Agent" };

const SORT_LABELS: Record<FileSort, string> = {
	updated: "Last changed",
	title: "Name",
};

export function SortSelect(props: {
	value: FileSort;
	archived: boolean;
	onChange: (value: FileSort) => void;
}) {
	const labels = props.archived
		? { ...SORT_LABELS, updated: "Last archived" }
		: SORT_LABELS;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="secondary"
						className="shrink-0 justify-between"
						aria-label={`Sort by: ${labels[props.value]}`}
					/>
				}
			>
				<ArrowsDownUp aria-hidden size={14} />
				<span className="hidden sm:inline">{labels[props.value]}</span>
				<CaretDown aria-hidden size={12} className="hidden sm:inline" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				{(["updated", "title"] as const).map((sort) => (
					<DropdownMenuItem key={sort} onClick={() => props.onChange(sort)}>
						{labels[sort]}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function ScopeSelect(props: {
	value: ScopeFilter;
	counts: Record<SharingScope, number>;
	makers: OsOutputMaker[];
	onChange: (value: ScopeFilter) => void;
}) {
	const { value, makers } = props;
	const maker = typeof value === "object" ? value : undefined;
	const label = typeof value === "string" ? SCOPE_LABELS[value] : value.name;
	const compactLabel =
		value === "all"
			? "All files"
			: value === "mine"
				? "Yours"
				: value === "organization"
					? "Team"
					: label;
	return (
		<DropdownMenuFilterProvider>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							variant="secondary"
							className="min-w-0 max-w-48 justify-between"
							aria-label={`Filter files: ${label}`}
						/>
					}
				>
					{maker || value === "mine" ? (
						<User aria-hidden size={14} />
					) : (
						<ShareNetwork aria-hidden size={14} />
					)}
					<span className="hidden truncate sm:inline">{label}</span>
					<span className="truncate sm:hidden">{compactLabel}</span>
					<CaretDown aria-hidden size={12} />
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="end"
					className="flex min-w-56 flex-col gap-1"
				>
					{makers.length > 0 && (
						<DropdownMenuFilterInput
							aria-label="Find a maker"
							placeholder="Find a maker…"
						/>
					)}
					<DropdownMenuList className="max-h-[min(20rem,50dvh)] overflow-y-auto overscroll-contain">
						{(["all", "mine", "organization"] as const).map((scope) => (
							<DropdownMenuItem
								key={scope}
								onClick={() => props.onChange(scope)}
							>
								<span className="min-w-32 flex-1">{SCOPE_LABELS[scope]}</span>
								<span className="tabular-nums text-kumo-subtle">
									{props.counts[scope]}
								</span>
							</DropdownMenuItem>
						))}
						{makers.length > 0 && (
							<DropdownMenuGroup>
								<DropdownMenuSeparator />
								<DropdownMenuLabel>Created by</DropdownMenuLabel>
								{makers.map((maker) => (
									<DropdownMenuItem
										key={`${maker.kind}:${maker.id}`}
										label={maker.name}
										onClick={() => props.onChange(maker)}
									>
										<span className="flex-1">{maker.name}</span>
										<span className="text-kumo-inactive">
											{MAKER_KIND[maker.kind]}
										</span>
									</DropdownMenuItem>
								))}
							</DropdownMenuGroup>
						)}
					</DropdownMenuList>
					<DropdownMenuEmpty className="px-2 py-1.5 text-kumo-subtle type-tedix-control">
						No makers match
					</DropdownMenuEmpty>
				</DropdownMenuContent>
			</DropdownMenu>
		</DropdownMenuFilterProvider>
	);
}
