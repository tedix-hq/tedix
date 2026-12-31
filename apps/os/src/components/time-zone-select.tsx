import { CaretUpDownIcon } from "@phosphor-icons/react";
import { useMemo } from "react";
import { Button } from "@/components/kumo/button";
import { Combobox } from "@/components/kumo/combobox";

/** Every zone the browser knows, with the computer's own first. */
export function timeZoneChoices(value: string): string[] {
	return [
		...new Set([
			Intl.DateTimeFormat().resolvedOptions().timeZone,
			value,
			"UTC",
			...Intl.supportedValuesOf("timeZone"),
		]),
	].filter(Boolean);
}

export function TimeZoneSelect({
	value,
	onChange,
	disabled,
}: {
	value: string;
	onChange: (timeZone: string) => void;
	disabled?: boolean;
}) {
	const zones = useMemo(() => timeZoneChoices(value), [value]);
	return (
		<Combobox
			items={zones}
			label="Time zone"
			value={value}
			disabled={disabled}
			// "new york" finds America/New_York.
			filter={(zone: string, query: string) =>
				zone
					.replaceAll("_", " ")
					.toLowerCase()
					.includes(query.trim().replaceAll("_", " ").toLowerCase())
			}
			onValueChange={(zone) => {
				if (zone) onChange(zone);
			}}
		>
			<Combobox.Trigger
				render={<Button variant="outline" className="w-full justify-between" />}
			>
				{value}
				<CaretUpDownIcon aria-hidden className="size-4 fill-current" />
			</Combobox.Trigger>
			<Combobox.Content className="max-w-[calc(100vw-2rem)]">
				<Combobox.Input
					aria-label="Search time zones"
					placeholder="Search by city…"
				/>
				<Combobox.Empty>No matches</Combobox.Empty>
				<Combobox.List>
					{(zone: string) => (
						<Combobox.Item key={zone} value={zone}>
							{zone}
						</Combobox.Item>
					)}
				</Combobox.List>
			</Combobox.Content>
		</Combobox>
	);
}
