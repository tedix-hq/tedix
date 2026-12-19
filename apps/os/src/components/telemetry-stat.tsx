import { MetricItem } from "@/components/kumo/metric-grid";

export function TelemetryStat({
	label,
	value,
	tone = "neutral",
}: {
	label: string;
	value: string;
	tone?: "neutral" | "warn" | "danger";
}) {
	return (
		<MetricItem
			data-tone={tone}
			emphasis="dialog"
			label={label}
			value={value}
			valueTone={
				tone === "warn" ? "warning" : tone === "danger" ? "error" : "strong"
			}
		/>
	);
}
