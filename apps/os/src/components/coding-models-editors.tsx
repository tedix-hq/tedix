import { Info, PencilSimple } from "@phosphor-icons/react";
import type { RunnerProviderModel } from "@tedix/api-contract/schemas/runner-policy";
import { runnerProviderModelSchema } from "@tedix/api-contract/schemas/runner-providers";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { ModelLimitsAndPrices } from "@/lib/runner-policy-provider-edits";

function ModelEditorPopover({
	label,
	action,
	icon,
	reset,
	onSave,
	children,
}: {
	label: string;
	action: string;
	icon: ReactNode;
	reset: () => void;
	onSave: (() => void) | undefined;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				if (next) reset();
				setOpen(next);
			}}
		>
			<WithTooltip label={label}>
				<PopoverTrigger
					render={<Button size="icon-xs" variant="ghost" aria-label={action} />}
				>
					{icon}
				</PopoverTrigger>
			</WithTooltip>
			<PopoverContent
				className="w-80 max-w-[calc(100vw-2rem)] p-4"
				align="start"
			>
				<form
					className="grid gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (!onSave) return;
						onSave();
						setOpen(false);
					}}
				>
					{children}
					<div className="flex justify-end gap-2">
						<Button
							type="button"
							size="sm"
							variant="ghost"
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button type="submit" size="sm" disabled={!onSave}>
							Save
						</Button>
					</div>
				</form>
			</PopoverContent>
		</Popover>
	);
}

function parseOptionalNumber(text: string): number | undefined {
	const trimmed = text.trim();
	return trimmed ? Number(trimmed) : undefined;
}

/**
 * Set limits and prices when models.dev lacks a complete price pair. Prices are US dollars per million tokens; empty clears a value.
 */
export function LimitsAndPricesPopover({
	name,
	saved,
	busy,
	onSave,
}: {
	/** The model's display name, or its slug when it has none. */
	name: string;
	saved: RunnerProviderModel;
	busy: boolean;
	onSave: (values: ModelLimitsAndPrices) => void;
}) {
	const initial = () => ({
		context: saved.limit?.context?.toString() ?? "",
		output: saved.limit?.output?.toString() ?? "",
		input: saved.cost?.input?.toString() ?? "",
		price: saved.cost?.output?.toString() ?? "",
	});
	const [form, setForm] = useState(initial);
	const context = parseOptionalNumber(form.context);
	const output = parseOptionalNumber(form.output);
	const inputPrice = parseOptionalNumber(form.input);
	const outputPrice = parseOptionalNumber(form.price);
	const values: ModelLimitsAndPrices = {
		limit: { context, output },
		cost: { input: inputPrice, output: outputPrice },
	};
	const invalid =
		!runnerProviderModelSchema.safeParse(values).success ||
		(context ?? 0) > 100_000_000 ||
		(output ?? 0) > 128_000 ||
		(inputPrice ?? 0) > 100_000 ||
		(outputPrice ?? 0) > 100_000 ||
		(inputPrice === undefined) !== (outputPrice === undefined);
	const field = (
		key: keyof typeof form,
		label: string,
		placeholder: string,
	) => (
		<label className="grid min-w-0 gap-1">
			<Text role="caption">{label}</Text>
			<Input
				size="sm"
				inputMode="decimal"
				aria-label={`${label} of ${name}`}
				placeholder={placeholder}
				value={form[key]}
				onChange={(event) =>
					setForm((current) => ({ ...current, [key]: event.target.value }))
				}
			/>
		</label>
	);
	return (
		<ModelEditorPopover
			label="Context size and prices"
			action={`Set context size and prices of ${name}`}
			icon={<Info aria-hidden size={12} />}
			reset={() => setForm(initial())}
			onSave={busy || invalid ? undefined : () => onSave(values)}
		>
			<Text role="label" weight="medium">
				Limits and prices
			</Text>
			<Text role="caption" tone="secondary">
				Usage uses these rates when models.dev has no price for this model.
			</Text>
			<div className="grid grid-cols-2 gap-3">
				{field("context", "Context tokens", "e.g. 128000")}
				{field("output", "Output limit tokens", "e.g. 8192")}
			</div>
			<Text role="label" weight="medium">
				USD per million tokens
			</Text>
			<div className="grid grid-cols-2 gap-3">
				{field("input", "Input", "e.g. 0.50")}
				{field("price", "Output", "e.g. 1.50")}
			</div>
			{invalid && (
				<Text role="caption" tone="error">
					Enter 1 to 100 million context tokens, 1 to 128,000 output tokens, and
					both prices from $0 to $100,000. Leave any unused limits or both
					prices blank.
				</Text>
			)}
		</ModelEditorPopover>
	);
}

/** Edit the one line Clef reads about what a model is good at. */
export function GoodAtPopover({
	name,
	saved,
	busy,
	onSave,
}: {
	/** The model's display name, or its slug when it has none. */
	name: string;
	saved: string;
	busy: boolean;
	onSave: (line: string) => void;
}) {
	const [line, setLine] = useState(saved);
	const trimmedLine = line.trim();
	return (
		<ModelEditorPopover
			label="What it is good at"
			action={`Edit what ${name} is good at`}
			icon={<PencilSimple aria-hidden size={12} />}
			reset={() => setLine(saved)}
			onSave={
				busy || trimmedLine === saved.trim()
					? undefined
					: () => onSave(trimmedLine)
			}
		>
			<Text role="label" weight="medium">
				Good at
			</Text>
			<Input
				size="sm"
				aria-label={`What ${name} is good at`}
				placeholder="General coding when empty"
				maxLength={160}
				value={line}
				onChange={(event) => setLine(event.target.value)}
			/>
			<Text role="caption" tone="secondary">
				Tedix shows it as Recommended and uses it when choosing a model for a
				task.
			</Text>
		</ModelEditorPopover>
	);
}
