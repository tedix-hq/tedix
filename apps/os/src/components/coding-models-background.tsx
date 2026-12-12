import { type OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { servesBackgroundModel } from "@tedix/api-contract/utils/runner-providers";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { type ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";

export function BackgroundModelField({
	policy,
	models,
	disabled,
	onChange,
}: {
	policy: OrganizationRunnerPolicy;
	models: readonly ModelCatalogModel[];
	disabled: boolean;
	onChange: (ref: string | undefined) => void;
}) {
	const backgroundModels = models.filter(
		(model) =>
			model.allowed &&
			model.selectable &&
			servesBackgroundModel(policy, model.provider),
	);
	return (
		<Surface className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
			<div>
				<Text weight="medium">Background model</Text>
				<Text role="caption" tone="secondary">
					Used for chat titles, default routing, and conversation summaries.
				</Text>
			</div>
			<Select
				value={policy.backgroundModelRef ?? ""}
				disabled={disabled}
				onValueChange={(value) => {
					if (value !== null) onChange(value || undefined);
				}}
			>
				<SelectTrigger
					aria-label="Background model"
					size="sm"
					className="max-w-full"
				>
					<SelectValue>
						{(value) =>
							value
								? (backgroundModels.find((model) => model.ref === value)
										?.label ?? String(value))
								: "Platform default"
						}
					</SelectValue>
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="">Platform default</SelectItem>
					{backgroundModels.map((model) => (
						<SelectItem key={model.ref} value={model.ref}>
							{model.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</Surface>
	);
}
