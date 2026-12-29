import { type ComponentProps, lazy, Suspense } from "react";
import { Button } from "@/components/kumo/button";

const LoadedPicker = lazy(async () => ({
	default: (await import("@/components/operation-picker")).OperationPicker,
}));

type PickerProps = ComponentProps<
	(typeof import("@/components/operation-picker"))["OperationPicker"]
>;

/** The same picker for a chat, where most people never open one. */
export function OperationPicker(props: PickerProps) {
	return (
		<Suspense
			fallback={
				<Button variant="outline" aria-label={props.label} disabled>
					{props.options.find(({ value }) => value === props.value)?.label ??
						props.selectedLabel ??
						props.label}
				</Button>
			}
		>
			<LoadedPicker {...props} />
		</Suspense>
	);
}
