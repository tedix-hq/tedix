import type { AnyFieldApi } from "@tanstack/react-form";
import type { ComponentProps, ReactNode } from "react";
import {
	Select,
	SelectContent,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";

type FormSelectProps = {
	field: AnyFieldApi;
	id: string;
	placeholder?: string;
	descriptionId?: string;
	errorId?: string;
	invalid?: boolean;
	showErrors?: boolean;
	disabled?: boolean;
	className?: string;
	children: ReactNode;
	items?: ComponentProps<typeof Select>["items"];
	onValueChange?: (value: string) => void;
};

export function FormSelect({
	field,
	id,
	placeholder,
	descriptionId,
	errorId,
	invalid = Boolean(field.state.meta.errors?.length),
	showErrors = true,
	disabled,
	className,
	children,
	items,
	onValueChange,
}: FormSelectProps) {
	const hasErrors = invalid && showErrors;
	const describedBy =
		[descriptionId, hasErrors ? errorId : undefined]
			.filter(Boolean)
			.join(" ") || undefined;
	const value = field.state.value ?? "";

	return (
		<Select
			items={items}
			value={value as string}
			onValueChange={(nextValue) => {
				field.handleChange(nextValue);
				if (typeof nextValue === "string") onValueChange?.(nextValue);
			}}
			disabled={disabled}
		>
			<SelectTrigger
				className={className ?? "w-full"}
				id={id}
				aria-labelledby={`${id}-label`}
				aria-invalid={hasErrors || undefined}
				aria-describedby={describedBy}
				aria-errormessage={hasErrors ? errorId : undefined}
			>
				<SelectValue placeholder={placeholder} />
			</SelectTrigger>
			<SelectContent>{children}</SelectContent>
		</Select>
	);
}
