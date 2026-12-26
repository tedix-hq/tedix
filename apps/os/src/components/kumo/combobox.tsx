import { Combobox as KumoCombobox } from "@cloudflare/kumo/components/combobox";
import type { ComponentProps } from "react";

import { cn } from "@/lib/utils";
import {
	overlayItemClasses,
	overlayLabelClasses,
	overlayPanelClasses,
} from "./overlay-styles";

function ComboboxRoot<Value, Multiple extends boolean | undefined = false>(
	props: Parameters<typeof KumoCombobox<Value, Multiple>>[0],
) {
	return <KumoCombobox<Value, Multiple> {...props} />;
}

function ComboboxContent({
	className,
	...props
}: ComponentProps<typeof KumoCombobox.Content>) {
	return (
		<KumoCombobox.Content
			className={cn(overlayPanelClasses, className)}
			{...props}
		/>
	);
}

function ComboboxItem({
	className,
	...props
}: ComponentProps<typeof KumoCombobox.Item>) {
	return (
		<KumoCombobox.Item
			className={cn(overlayItemClasses, "items-center", className)}
			{...props}
		/>
	);
}

function ComboboxGroupLabel({
	className,
	...props
}: ComponentProps<typeof KumoCombobox.GroupLabel>) {
	return (
		<KumoCombobox.GroupLabel
			className={cn(overlayLabelClasses, className)}
			{...props}
		/>
	);
}

/** Kumo's combobox with the panel, rows and labels every other overlay uses. */
export const Combobox = Object.assign(ComboboxRoot, {
	...KumoCombobox,
	Content: ComboboxContent,
	Item: ComboboxItem,
	GroupLabel: ComboboxGroupLabel,
});
