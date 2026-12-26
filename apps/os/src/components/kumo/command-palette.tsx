import { CommandPalette as KumoCommandPalette } from "@cloudflare/kumo/components/command-palette";
import { DialogTitle } from "@cloudflare/kumo/components/dialog";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import { overlayItemClasses, overlayLabelClasses } from "./overlay-styles";

function CommandPaletteTitle(props: ComponentProps<typeof DialogTitle>) {
	return <DialogTitle {...props} data-os-command-palette-title="" />;
}

function CommandPaletteItem({
	className,
	...props
}: ComponentProps<typeof KumoCommandPalette.Item>) {
	return (
		<KumoCommandPalette.Item
			className={cn(
				overlayItemClasses,
				"data-highlighted:bg-kumo-tint",
				className,
			)}
			{...props}
		/>
	);
}

function CommandPaletteGroupLabel({
	className,
	...props
}: ComponentProps<typeof KumoCommandPalette.GroupLabel>) {
	return (
		<KumoCommandPalette.GroupLabel
			className={cn(overlayLabelClasses, "mb-0", className)}
			{...props}
		/>
	);
}

/**
 * App-local entrypoint for Kumo's keyboard-first command surface. Product
 * route and resource ownership stays local; Kumo supplies accessible behavior.
 */
const CommandPalette = {
	...KumoCommandPalette,
	Item: CommandPaletteItem,
	GroupLabel: CommandPaletteGroupLabel,
};

export { CommandPalette, CommandPaletteTitle };
