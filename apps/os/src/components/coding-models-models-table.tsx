import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Table,
	TableBody,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { type ModelLimitsAndPrices } from "@/lib/runner-policy-provider-edits";
import { ModelRow } from "./coding-models-model-row";
import { MoreInfo } from "./coding-models-shared";

export function ModelsTable({
	provider,
	visible,
	infoFor,
	retiredFor,
	reported,
	forCoding,
	selected,
	onToggle,
	onToggleVisible,
	canEdit,
	busy,
	onHidden,
	onGoodAt,
	onLimitsAndPrices,
}: {
	provider: RunnerProvider;
	visible: string[];
	infoFor: (slug: string) => ModelsDevModel | undefined;
	retiredFor: (slug: string) => boolean;
	reported: Set<string>;
	forCoding: boolean;
	selected: Set<string>;
	onToggle: (slug: string, on: boolean) => void;
	onToggleVisible: (on: boolean) => void;
	canEdit: boolean;
	busy: boolean;
	onHidden: (slugs: string[], hidden: boolean) => void;
	onGoodAt: (slug: string, line: string) => void;
	onLimitsAndPrices: (slug: string, values: ModelLimitsAndPrices) => void;
}) {
	const allVisibleSelected =
		visible.length > 0 && visible.every((slug) => selected.has(slug));
	const someVisibleSelected = visible.some((slug) => selected.has(slug));
	return (
		// Keep horizontal table gestures and mouse presses out of the
		// drawer's pointer capture while allowing vertical touch swipes.
		<Table
			scrollLabel={`${provider.name} models`}
			data-base-ui-swipe-ignore="x"
		>
			<TableHeader>
				<TableRow>
					{canEdit && (
						<TableHead className="w-8">
							<Checkbox
								aria-label="Select all models shown"
								checked={allVisibleSelected}
								indeterminate={someVisibleSelected && !allVisibleSelected}
								onCheckedChange={(checked) => onToggleVisible(Boolean(checked))}
							/>
						</TableHead>
					)}
					<TableHead>Model</TableHead>
					<TableHead className="max-sm:hidden">Context</TableHead>
					<TableHead className="max-sm:hidden">
						<span className="inline-flex items-center gap-1">
							Input / output per 1M
							<MoreInfo label="Where prices come from">
								Input / output price in US dollars per million tokens, from
								models.dev or the imported configuration. Your provider decides
								what you pay.
							</MoreInfo>
						</span>
					</TableHead>
					<TableHead className="w-14 text-end">On</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{visible.map((slug) => (
					<ModelRow
						key={slug}
						providerName={provider.name}
						slug={slug}
						info={infoFor(slug)}
						retired={retiredFor(slug)}
						model={provider.models[slug] ?? {}}
						reported={reported.has(slug)}
						forCoding={forCoding}
						selected={selected.has(slug)}
						onSelect={canEdit ? (on) => onToggle(slug, on) : undefined}
						canEdit={canEdit}
						busy={busy}
						onHidden={(hidden) => onHidden([slug], hidden)}
						onGoodAt={(line) => onGoodAt(slug, line)}
						onLimitsAndPrices={
							provider.kind === "gateway" &&
							Object.hasOwn(provider.models, slug)
								? (values) => onLimitsAndPrices(slug, values)
								: undefined
						}
					/>
				))}
			</TableBody>
		</Table>
	);
}
