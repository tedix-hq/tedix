import { SettingsRow } from "@/components/kumo/settings-row";
import { cn } from "@/lib/utils";
import { toneClass } from "./desktop-settings-panel-parts";

export interface AgentStatusRowModel {
	key: string;
	icon?: React.ComponentType<{ size?: number }>;
	image?: string;
	title: string;
	lines: React.ReactNode[];
	tone?: "warn";
	controls: React.ReactNode[];
	below?: React.ReactNode;
}

export function AgentStatusRow({ row }: { row: AgentStatusRowModel }) {
	return (
		<SettingsRow
			className={cn(
				"sm:items-start",
				(row.image || row.icon) &&
					"sm:grid-cols-[2.25rem_minmax(12rem,1fr)_minmax(0,auto)]",
			)}
			description={
				<div className={toneClass(row.tone)}>
					{row.lines}
					{row.below}
				</div>
			}
			icon={
				row.image ? (
					<img
						alt=""
						className="size-5 rounded-md object-contain"
						src={row.image}
					/>
				) : row.icon ? (
					<row.icon size={18} />
				) : undefined
			}
			title={row.title}
		>
			<span className="flex flex-wrap items-center gap-1.5 sm:justify-end">
				{row.controls}
			</span>
		</SettingsRow>
	);
}
