import { useQuery } from "@tanstack/react-query";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { ModelSettingsForm } from "./tedi-model-settings-form";
import { modelOverride } from "./tedi-settings-config";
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
			defaultRef={
				models.data?.selections.find(({ kind }) => kind === "org_default")
					?.modelRef
			}
			gone={tedi.primaryModel?.gone}
			loading={!models.isSuccess}
			disabled={disabled}
			onSave={(value) =>
				onSave({
					runtimeOverrides: modelOverride(tedi.runtimeOverrides, value.model),
				})
			}
		/>
	);
}
