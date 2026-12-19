import {
	CHAT_MODEL_DISPLAY_NAME_LIMIT,
	CHAT_MODEL_NOTE_LIMIT,
} from "@tedix/api-contract/schemas/model-catalog-preferences";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import type { ModelPresentations } from "./organization-chat-model-list";

export function OrganizationChatModelRow({
	model,
	shown,
	retired,
	presentation,
	disabled,
	canMoveUp,
	canMoveDown,
	onShownChange,
	onMove,
	onPresentationChange,
}: {
	model: ModelCatalogModel;
	shown: boolean;
	retired: boolean;
	presentation: ModelPresentations[string] | undefined;
	disabled: boolean;
	canMoveUp: boolean;
	canMoveDown: boolean;
	onShownChange: (shown: boolean) => void;
	onMove: (direction: -1 | 1) => void;
	onPresentationChange: (field: "displayName" | "note", value: string) => void;
}) {
	return (
		<li className="flex min-w-0 flex-wrap items-center gap-2">
			<Switch
				aria-label={`Show ${model.label}`}
				checked={shown}
				disabled={disabled}
				onCheckedChange={onShownChange}
			/>
			<div className="grid min-w-0 flex-1">
				<Text role="body" title={model.modelId}>
					{model.label}
					{retired && " (Retired?)"}
				</Text>
				{!model.allowed && model.deniedBy && (
					<Text role="label" tone="secondary">
						Not available now: {model.deniedBy.detail}
					</Text>
				)}
			</div>
			<Button
				variant="secondary"
				size="sm"
				aria-label={`Move ${model.label} up`}
				disabled={disabled || !canMoveUp}
				onClick={() => onMove(-1)}
			>
				Up
			</Button>
			<Button
				variant="secondary"
				size="sm"
				aria-label={`Move ${model.label} down`}
				disabled={disabled || !canMoveDown}
				onClick={() => onMove(1)}
			>
				Down
			</Button>
			<div className="grid min-w-0 basis-full gap-2 sm:grid-cols-2">
				<label className="grid gap-1">
					<Text as="span" role="label">
						Display name
					</Text>
					<Input
						aria-label={`Display name for ${model.label}`}
						value={presentation?.displayName ?? ""}
						placeholder={model.label}
						maxLength={CHAT_MODEL_DISPLAY_NAME_LIMIT}
						disabled={disabled}
						onChange={(event) =>
							onPresentationChange("displayName", event.target.value)
						}
					/>
				</label>
				<label className="grid gap-1">
					<Text as="span" role="label">
						Note
					</Text>
					<Input
						aria-label={`Note for ${model.label}`}
						value={presentation?.note ?? ""}
						maxLength={CHAT_MODEL_NOTE_LIMIT}
						disabled={disabled}
						onChange={(event) =>
							onPresentationChange("note", event.target.value)
						}
					/>
				</label>
			</div>
		</li>
	);
}
