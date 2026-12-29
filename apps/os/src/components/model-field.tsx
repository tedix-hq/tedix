import { useQuery } from "@tanstack/react-query";
import { indexModelsDev } from "@tedix/api-contract/utils/models-dev";
import {
	modelUnavailableReason,
	modelUse,
} from "@tedix/api-contract/utils/model-guide";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import {
	ChatModelPicker,
	modelCost,
	type PickerModel,
} from "@/components/chat-model-picker";
import { Text } from "@/components/kumo/text";
import { osQuery } from "@/lib/os-query-options";
import {
	useFavoriteChatModels,
	useRecentChatModels,
} from "@/lib/use-chat-model-preference";

export type ModelFieldModel = PickerModel &
	Pick<ModelCatalogModel, "allowed" | "selectable" | "deniedBy">;

/** The chat's model list as a form field, with what the choice means below it. */
export function ModelField({
	id,
	models,
	value,
	onChange,
	defaultRef,
	defaultChoice,
	missingLabel = "Choose a model",
	disabled,
	describedBy,
	invalid,
}: {
	id: string;
	/** Models that cannot be chosen now are listed last, with the reason. */
	models: readonly ModelFieldModel[];
	value: string;
	onChange: (ref: string) => void;
	defaultRef?: string | null;
	defaultChoice?: { label: string; note: string };
	/** What the field reads when no listed model is chosen. */
	missingLabel?: string;
	disabled?: boolean;
	describedBy?: string;
	invalid?: boolean;
}) {
	const { favorites } = useFavoriteChatModels();
	const { recents } = useRecentChatModels();
	const details = useQuery({
		...osQuery.modelCatalog.listProviderModels.queryOptions({ input: {} }),
		staleTime: 5 * 60_000,
	});
	const chosen = models.find((model) => model.ref === value);
	const source = chosen?.modelsDev ?? chosen;
	const about = chosen
		? [
				chosen.selectable
					? null
					: "An older model; it stays until you replace it",
				modelUnavailableReason(chosen),
				chosen.presentation?.note ?? modelUse(chosen),
				modelCost(
					chosen,
					source &&
						indexModelsDev(details.data?.models ?? []).get(
							source.provider ?? "",
							source.modelId,
						),
				),
			]
				.filter(Boolean)
				.join(" · ")
		: null;
	return (
		<div className="grid min-w-0 gap-1.5">
			<ChatModelPicker
				fieldId={id}
				describedBy={describedBy}
				invalid={invalid}
				disabled={disabled}
				models={models}
				choices={models.filter((model) => model.allowed && model.selectable)}
				unavailable={models
					.filter((model) => !model.allowed && model.selectable)
					.map((model) => ({
						...model,
						reason: modelUnavailableReason(model) ?? "Not available now",
					}))}
				catalog={details.data?.models}
				favorites={favorites}
				recents={recents}
				defaultRef={defaultRef}
				defaultChoice={defaultChoice}
				emptyLabel={missingLabel}
				selectedRef={value}
				onSelect={onChange}
			/>
			{about && (
				<Text role="caption" tone="secondary">
					{about}
				</Text>
			)}
		</div>
	);
}
