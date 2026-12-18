import type { ReactNode } from "react";
import { SettingsRow } from "@/components/kumo/settings-row";

export function SettingsRecordRow({
	title,
	description,
	trailing,
}: {
	title: ReactNode;
	description?: ReactNode;
	trailing: ReactNode;
}) {
	return (
		<li>
			<SettingsRow title={title} description={description} className="p-3">
				{trailing}
			</SettingsRow>
		</li>
	);
}
