import { useId, type ReactNode } from "react";
import {
	SectionHeader,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { type TediWidgetConfig } from "@/lib/tedi-widget-config";

export type EditDraft = <K extends keyof TediWidgetConfig>(
	key: K,
	value: TediWidgetConfig[K],
) => void;

export function Group({
	title,
	children,
}: {
	title: string;
	children: ReactNode;
}) {
	return (
		<SettingsSection>
			<SectionHeader>
				<SectionTitle>{title}</SectionTitle>
			</SectionHeader>
			<SettingsSectionContent className="grid items-start gap-4 @min-[30rem]/widget-fields:grid-cols-2">
				{children}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
export function Choice({
	label,
	value,
	options,
	onChange,
	disabled,
}: {
	label: string;
	value: string;
	options: Array<[string, string]>;
	onChange(value: string): void;
	disabled: boolean;
}) {
	const id = useId();
	return (
		<div className="grid gap-1">
			<Label htmlFor={id}>{label}</Label>
			<Select
				value={value}
				disabled={disabled}
				onValueChange={(next) => next && onChange(next)}
			>
				<SelectTrigger id={id} aria-label={label}>
					<SelectValue>
						{options.find(([key]) => key === value)?.[1] ?? value}
					</SelectValue>
				</SelectTrigger>
				<SelectContent>
					{options.map(([key, text]) => (
						<SelectItem key={key} value={key}>
							{text}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);
}
