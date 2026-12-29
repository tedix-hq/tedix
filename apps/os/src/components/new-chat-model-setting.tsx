import { useId } from "react";
import { canStartChatsOnOwnModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import { ownModelName } from "@tedix/api-contract/schemas/model-fallback";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import type { CodingModels } from "./use-coding-models";

const TEDIX_DEFAULT = "__tedix_default__";
const CURRENT_BEHAVIOR = "__current_behavior__";

export function NewChatModelSetting({ models }: { models: CodingModels }) {
	const id = useId();
	const { canImport, chatCatalog, policy, commit, save, offerChatDefault } =
		models;
	const choices = (chatCatalog.data?.models ?? []).filter(
		canStartChatsOnOwnModel,
	);
	const savedRef = policy.newChatModelRef;
	const selected = choices.find((model) => model.ref === savedRef);
	const label =
		selected?.presentation?.displayName ??
		selected?.label ??
		(savedRef
			? `${ownModelName(savedRef)} (unavailable)`
			: savedRef === null
				? "Tedix’s default"
				: "Current behavior");
	const choose = (value: string | null) =>
		commit(() => ({ ...policy, newChatModelRef: value }));

	return (
		<div className="grid min-w-0 max-w-lg gap-2">
			<Label htmlFor={id}>New chats start on</Label>
			<Select
				value={
					savedRef === undefined
						? CURRENT_BEHAVIOR
						: (savedRef ?? TEDIX_DEFAULT)
				}
				disabled={!canImport || save.isPending || chatCatalog.isPending}
				onValueChange={(value) => {
					if (value) void choose(value === TEDIX_DEFAULT ? null : value);
				}}
			>
				<SelectTrigger id={id}>
					<SelectValue>{label}</SelectValue>
				</SelectTrigger>
				<SelectContent>
					<SelectItem value={TEDIX_DEFAULT}>Tedix’s default</SelectItem>
					{choices.map((model) => (
						<SelectItem key={model.ref} value={model.ref}>
							{model.presentation?.displayName ?? model.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<Text role="caption" tone="secondary">
				Applies to new chats and schedules without their own model. People can
				pick a different model in a chat.
			</Text>
			{savedRef && chatCatalog.isSuccess && !selected && (
				<Text role="caption">
					This model is unavailable. Chats and schedules that need it wait for
					another choice without using Tedix credits.
				</Text>
			)}
			{canImport && offerChatDefault && (
				<div className="flex flex-wrap items-center gap-2">
					<Text role="caption">
						Choose whether new chats start on your own AI.
					</Text>
					<Button
						size="sm"
						variant="ghost"
						disabled={save.isPending}
						onClick={() =>
							void commit(() => ({
								...policy,
								newChatModelOfferDismissed: true,
							}))
						}
					>
						Keep as it is
					</Button>
				</div>
			)}
		</div>
	);
}
