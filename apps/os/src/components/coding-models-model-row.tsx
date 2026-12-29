import { GoodAtPopover, LimitsAndPricesPopover } from "./coding-models-editors";
import type { RunnerProviderModel } from "@tedix/api-contract/schemas/runner-policy";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { formatContextTokens } from "@tedix/api-contract/utils/models-dev";
import { Badge } from "@/components/kumo/badge";
import { Checkbox } from "@/components/kumo/checkbox";
import { Switch } from "@/components/kumo/switch";
import { TableCell, TableRow } from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import { formatUsd } from "@/lib/format";
import { type ModelLimitsAndPrices } from "@/lib/runner-policy-provider-edits";

/** "$3.00 / $15.00" per 1M tokens, input then output. */
function shortPrice(
	model:
		| Pick<ModelsDevModel, "inputUsdPerMillion" | "outputUsdPerMillion">
		| undefined,
) {
	if (
		!model ||
		model.inputUsdPerMillion === null ||
		model.outputUsdPerMillion === null
	)
		return null;
	return `${formatUsd(model.inputUsdPerMillion)} / ${formatUsd(model.outputUsdPerMillion)}`;
}

export function ModelRow({
	providerName,
	slug,
	info,
	retired,
	model,
	reported,
	forCoding,
	selected,
	onSelect,
	canEdit,
	busy,
	onHidden,
	onGoodAt,
	onLimitsAndPrices,
}: {
	providerName: string;
	slug: string;
	/** What models.dev lists for this model, when it lists it. */
	info: ModelsDevModel | undefined;
	/** models.dev lists this vendor's models but no longer this one. */
	retired?: boolean;
	model: RunnerProviderModel;
	reported: boolean;
	/** Coding Work can run on this provider's models. */
	forCoding: boolean;
	selected: boolean;
	onSelect?: (on: boolean) => void;
	canEdit: boolean;
	busy: boolean;
	onHidden: (hidden: boolean) => void;
	onGoodAt: (line: string) => void;
	onLimitsAndPrices?: (values: ModelLimitsAndPrices) => void;
}) {
	const name = model.name ?? info?.name ?? slug;
	const listedPrice = shortPrice(info);
	const savedPrice = shortPrice({
		inputUsdPerMillion: model.cost?.input ?? null,
		outputUsdPerMillion: model.cost?.output ?? null,
	});
	// Gateway estimates use the complete catalog pair before a saved pair.
	const price = onLimitsAndPrices
		? (listedPrice ?? savedPrice)
		: (savedPrice ?? listedPrice);
	return (
		<TableRow data-state={selected ? "selected" : undefined}>
			{onSelect && (
				<TableCell className="w-8">
					<Checkbox
						aria-label={`Select ${name}`}
						checked={selected}
						onCheckedChange={(checked) => onSelect(checked === true)}
					/>
				</TableCell>
			)}
			<TableCell className="min-w-48 whitespace-normal">
				<span className="flex flex-wrap items-center gap-1.5">
					<Text as="span" weight="medium">
						{name}
					</Text>
					{info?.reasoning && <Badge variant="outline">Reasoning</Badge>}
					{info?.toolCall && (
						<Badge variant="outline" title="Can call tools">
							Tools
						</Badge>
					)}
					{info?.imageInput && (
						<Badge variant="outline" title="Accepts images as input">
							Images
						</Badge>
					)}
					{info?.fileInput && (
						<Badge variant="outline" title="Accepts files as input">
							Files
						</Badge>
					)}
					{forCoding && !model.hidden && info?.toolCall === false && (
						<WithTooltip label="models.dev says this model cannot call tools, so coding Work cannot use it. Turn it off so runs do not pick it.">
							<span className="inline-flex cursor-default">
								<Badge variant="warning">No tool calls</Badge>
							</span>
						</WithTooltip>
					)}
					{info && info.reasoningEfforts.length > 0 && (
						<WithTooltip
							label={`Effort levels: ${info.reasoningEfforts.join(", ")}`}
						>
							<span className="inline-flex cursor-default">
								<Badge variant="outline">Effort</Badge>
							</span>
						</WithTooltip>
					)}
					{retired && (
						<WithTooltip label="models.dev no longer lists this model, so its vendor may have retired it. Calls to it may fail.">
							<span className="inline-flex cursor-default">
								<Badge variant="warning">Retired?</Badge>
							</span>
						</WithTooltip>
					)}
					{model.goodAt && (
						<WithTooltip label={`Good at: ${model.goodAt}`}>
							<span className="inline-flex cursor-default">
								<Badge variant="success">Recommended</Badge>
							</span>
						</WithTooltip>
					)}
					{reported && (
						<WithTooltip label="One of your computers reports this model.">
							<span className="inline-flex cursor-default">
								<Badge variant="secondary">Reported</Badge>
							</span>
						</WithTooltip>
					)}
					{canEdit && (
						<GoodAtPopover
							name={name}
							saved={model.goodAt ?? ""}
							busy={busy}
							onSave={onGoodAt}
						/>
					)}
					{canEdit && !listedPrice && onLimitsAndPrices && (
						<LimitsAndPricesPopover
							name={name}
							saved={model}
							busy={busy}
							onSave={onLimitsAndPrices}
						/>
					)}
				</span>
				{name !== slug && (
					<Text
						as="span"
						role="caption"
						tone="mono-secondary"
						className="block break-all"
					>
						{slug}
					</Text>
				)}
				{price && (
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="block tabular-nums sm:hidden"
					>
						{price} per 1M
					</Text>
				)}
			</TableCell>
			<TableCell className="max-sm:hidden">
				<Text as="span" role="caption" tone="secondary">
					{formatContextTokens(
						model.limit?.context ?? info?.contextTokens ?? null,
					)?.replace(" context", "") ?? "—"}
				</Text>
			</TableCell>
			<TableCell className="max-sm:hidden">
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="tabular-nums"
				>
					{price ?? "—"}
				</Text>
			</TableCell>
			<TableCell className="text-end">
				<Switch
					aria-label={`Show ${name} for ${providerName}`}
					checked={!model.hidden}
					disabled={!canEdit || busy}
					onCheckedChange={(checked) => onHidden(checked !== true)}
				/>
			</TableCell>
		</TableRow>
	);
}
