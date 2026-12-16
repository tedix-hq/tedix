import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { CaretDown, ShareNetwork, User } from "@phosphor-icons/react";

export type ScopeFilter = "all" | "mine" | "organization";

export function ScopeSelect(props: {
	value: ScopeFilter;
	counts: Record<ScopeFilter, number>;
	onChange: (value: ScopeFilter) => void;
}) {
	const labels: Record<ScopeFilter, string> = {
		all: "Yours and shared",
		mine: "Created by you",
		organization: "Shared in team",
	};
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button variant="secondary" className="shrink-0 justify-between" />
				}
			>
				{props.value === "mine" ? (
					<User aria-hidden size={14} />
				) : (
					<ShareNetwork aria-hidden size={14} />
				)}
				<span className="hidden sm:inline">{labels[props.value]}</span>
				<span className="sm:hidden">
					{props.value === "all"
						? "All sharing"
						: props.value === "mine"
							? "Yours"
							: "Team"}
				</span>
				<CaretDown aria-hidden size={12} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				{(["all", "mine", "organization"] as const).map((scope) => (
					<DropdownMenuItem key={scope} onClick={() => props.onChange(scope)}>
						<span className="min-w-32 flex-1">{labels[scope]}</span>
						<span className="tabular-nums text-kumo-inactive">
							{props.counts[scope]}
						</span>
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
