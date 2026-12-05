import { Form } from "@cloudflare/kumo/primitives/form";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function SettingsForm({
	className,
	...props
}: ComponentProps<typeof Form>) {
	return (
		<Form
			noValidate={false}
			className={cn(
				"grid min-w-0 gap-4 [&>button]:justify-self-start",
				className,
			)}
			{...props}
		/>
	);
}
