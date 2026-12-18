import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	EMBEDDED_TURN_QUOTA_DEFAULTS,
	numberFieldValue,
	withQuotaField,
} from "@/components/widget-experience-draft";
import { Group, type EditDraft } from "@/components/widget-experience-fields";
import { type TediWidgetConfig } from "@/lib/tedi-widget-config";

export function ExperienceQuotaSection({
	ids,
	draft,
	edit,
}: {
	ids: string;
	draft: TediWidgetConfig;
	edit: EditDraft;
}) {
	return (
		<Group title="Usage limits">
			{(
				[
					[
						"visitorTurnsPerHour",
						"Turns per visitor per hour",
						EMBEDDED_TURN_QUOTA_DEFAULTS.visitorTurnsPerHour,
						"Each website visitor can start this many turns per hour; above it the widget shows the capacity message until the hour rolls over. Leave empty for the default.",
					],
					[
						"originTurnsPerHour",
						"Turns per website per hour",
						EMBEDDED_TURN_QUOTA_DEFAULTS.originTurnsPerHour,
						"All visitors of one website together can start this many turns per hour; above it every visitor sees the capacity message until the hour rolls over. Leave empty for the default.",
					],
				] as const
			).map(([key, label, fallback, help]) => (
				<div key={key} className="grid gap-1">
					<Label htmlFor={`${ids}-${key}`}>{label}</Label>
					<Input
						id={`${ids}-${key}`}
						type="number"
						min={1}
						step={1}
						inputMode="numeric"
						aria-label={label}
						placeholder={String(fallback)}
						value={numberFieldValue(draft.turnQuota?.[key])}
						onChange={(event) => {
							if (event.currentTarget.validity.badInput) return;
							const next = withQuotaField(
								draft.turnQuota,
								key,
								event.currentTarget.value,
							);
							if (next !== draft.turnQuota) edit("turnQuota", next);
						}}
					/>
					<span className="font-normal text-kumo-subtle type-tedix-body">
						{help}
					</span>
				</div>
			))}
		</Group>
	);
}
