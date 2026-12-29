import { DotsThree } from "@phosphor-icons/react";
import type * as React from "react";
import { Button } from "./button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "./dropdown-menu";

/** The '⋯' button and menu for one row or page. */
export function RowActionsMenu({
	label,
	children,
	size = "icon-sm",
}: {
	label: string;
	children: React.ReactNode;
	/** `icon` beside standard page actions; rows keep the compact default. */
	size?: "icon" | "icon-sm";
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button aria-label={label} title={label} size={size} variant="ghost">
						<DotsThree size={16} weight="bold" />
					</Button>
				}
			/>
			<DropdownMenuContent align="end">{children}</DropdownMenuContent>
		</DropdownMenu>
	);
}
