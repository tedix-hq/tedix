import { useQuery } from "@tanstack/react-query";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { ModelSettingsForm, modelOverride } from "./tedi-settings-forms";
import type { TediSettingsEditorProps } from "./tedi-settings-update";

export function TediModelSettings({
	tediId,
	tedi,
	disabled,
	onSave,
}: TediSettingsEditorProps & { tediId: string }) {
	const models = useQuery(modelCatalogQueryOptions(tediId));

	return (
		<ModelSettingsForm
			value={tedi.primaryModel?.ref ?? ""}
			currentLabel={tedi.primaryModel?.label}
			models={models.data?.models ?? []}
			disabled={disabled}
			onSave={(value) =>
				onSave({
					runtimeOverrides: modelOverride(tedi.runtimeOverrides, value.model),
				})
			}
		/>
	);
}
