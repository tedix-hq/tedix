import { CheckCircle, Prohibit } from "@phosphor-icons/react";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RoutingTier } from "@tedix/api-contract/schemas/runner-routing";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { useState } from "react";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import {
	DEFAULT_EFFORT_SENTINEL,
	EFFORT_LABELS,
	type EffortLevel,
	TIER_DESCRIPTIONS,
	TIER_LABELS,
} from "@/lib/runner-policy";
import {
	formatModelLabel,
	type ProviderSummary,
	providerDescriptor,
	readTierProviderCell,
} from "@/lib/runner-policy-providers-read";

const CUSTOM_MODEL_SENTINEL = "__custom__";

export interface CellEditorTarget {
	provider: ProviderSummary;
	tier: RoutingTier;
}

export function CellEditorDialog({
	open,
	onOpenChange,
	target,
	policy,
	busy,
	onSave,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	target: CellEditorTarget | null;
	policy: OrganizationRunnerPolicy;
	busy: boolean;
	onSave: (
		providerId: string,
		tier: RoutingTier,
		next: {
			modelSlug: string;
			effort: EffortLevel | null;
			context?: string | null;
		} | null,
		reason: string,
	) => void;
}) {
	const provider = target?.provider ?? null;
	const tier = target?.tier ?? "general";
	const cell = provider
		? readTierProviderCell(policy, provider.id, tier)
		: null;
	const desc = provider
		? providerDescriptor(effectiveProviders(policy), provider.id)
		: null;

	const [selectedKey, setSelectedKey] = useState<string>("");
	const [modelSelection, setModelSelection] = useState<string>("");
	const [customModel, setCustomModel] = useState<string>("");
	const [effort, setEffort] = useState<string>(DEFAULT_EFFORT_SENTINEL);
	const [billing, setBilling] = useState<string>("");
	const [reason, setReason] = useState<string>("");
	const [saveError, setSaveError] = useState<string | null>(null);

	const targetKey = provider
		? `${provider.id}:${tier}:${cell?.modelSlug ?? ""}:${cell?.effort ?? ""}:${open}`
		: "";
	if (provider && open && targetKey !== selectedKey) {
		setSelectedKey(targetKey);
		const existingSlug = cell?.modelSlug ?? provider.liveModels[0]?.id ?? "";
		const inList = provider.liveModels.some((m) => m.id === existingSlug);
		setModelSelection(inList ? existingSlug : CUSTOM_MODEL_SENTINEL);
		setCustomModel(inList ? "" : existingSlug);
		setEffort(cell?.effort ?? DEFAULT_EFFORT_SENTINEL);
		setBilling(cell?.context ?? provider.billing);
		setReason("");
		setSaveError(null);
	}

	const resolvedModelSlug =
		modelSelection === CUSTOM_MODEL_SENTINEL
			? customModel.trim()
			: modelSelection.trim();
	const canSubmit = Boolean(
		provider && resolvedModelSlug && !/\s/.test(resolvedModelSlug),
	);

	const handleSave = (next: Parameters<typeof onSave>[2]) => {
		if (!provider || busy) return;
		setSaveError(null);
		try {
			onSave(provider.id, tier, next, reason.trim());
		} catch (error) {
			setSaveError(errorMessage(error, "The model change could not be saved."));
		}
	};

	const handleOpenChange = (nextOpen: boolean) => {
		if (!nextOpen) setSaveError(null);
		onOpenChange(nextOpen);
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						{provider
							? `${provider.name} · ${TIER_LABELS[tier]}`
							: "Edit model"}
					</DialogTitle>
					<DialogDescription>
						{TIER_DESCRIPTIONS[tier]}. Saving creates a new version of these
						settings.
					</DialogDescription>
				</DialogHeader>

				{provider && desc && (
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (!canSubmit || busy) return;
							handleSave({
								modelSlug: resolvedModelSlug,
								effort:
									effort === DEFAULT_EFFORT_SENTINEL
										? null
										: (effort as EffortLevel),
								context: billing.trim() || null,
							});
						}}
					>
						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Model {provider.liveModelCount > 0 ? "(live list)" : ""}
							</Text>
							<Select
								value={modelSelection}
								onValueChange={(value) => setModelSelection(String(value))}
							>
								<SelectTrigger aria-label="Model" size="sm">
									<SelectValue>
										{(val) =>
											val === CUSTOM_MODEL_SENTINEL
												? "Custom model ID…"
												: formatModelLabel(
														provider.id,
														String(val),
														provider.liveModels,
													)
										}
									</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{provider.liveModels.map((model) => (
										<SelectItem key={model.id} value={model.id}>
											{model.label && model.label !== model.id
												? `${model.label} (${model.id})`
												: model.id}
										</SelectItem>
									))}
									<SelectItem value={CUSTOM_MODEL_SENTINEL}>
										Custom model ID…
									</SelectItem>
								</SelectContent>
							</Select>
						</label>

						{modelSelection === CUSTOM_MODEL_SENTINEL && (
							<label className="grid gap-1.5">
								<Text role="label" weight="medium">
									Custom model slug
								</Text>
								<Input
									size="sm"
									value={customModel}
									onChange={(event) => setCustomModel(event.target.value)}
									placeholder={
										provider.id === "opencode"
											? "e.g. azure/gpt-6.2-sol"
											: "e.g. gpt-6.1-terra"
									}
								/>
							</label>
						)}

						{desc.supportedEfforts.length > 0 && (
							<label className="grid gap-1.5">
								<Text role="label" weight="medium">
									Effort
								</Text>
								<Select
									value={effort}
									onValueChange={(value) => setEffort(String(value))}
								>
									<SelectTrigger aria-label="Effort" size="sm">
										<SelectValue>
											{(val) => EFFORT_LABELS[String(val)] ?? String(val)}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										<SelectItem value={DEFAULT_EFFORT_SENTINEL}>
											Model default
										</SelectItem>
										{desc.supportedEfforts.map((level) => (
											<SelectItem key={level} value={level}>
												{EFFORT_LABELS[level] ?? level}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</label>
						)}

						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Who pays (shown in provider summary)
							</Text>
							<Input
								size="sm"
								value={billing}
								onChange={(event) => setBilling(event.target.value)}
								placeholder={desc.defaultBilling}
							/>
						</label>

						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Change note (optional)
							</Text>
							<Input
								size="sm"
								value={reason}
								onChange={(event) => setReason(event.target.value)}
								placeholder="e.g. Switch Codex mechanical to GPT-6.1 Terra"
							/>
						</label>

						{saveError && (
							<Alert variant="destructive" description={saveError} />
						)}

						<DialogFooter className="flex flex-wrap items-center justify-between gap-2">
							<div>
								{cell?.enabled && (
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={() => handleSave(null)}
									>
										<Prohibit size={14} />
										Turn off
									</Button>
								)}
							</div>
							<div className="flex items-center gap-2">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={() => handleOpenChange(false)}
								>
									Cancel
								</Button>
								<Button
									type="submit"
									size="sm"
									disabled={!canSubmit || busy}
									loading={busy}
								>
									<CheckCircle size={14} />
									Save revision
								</Button>
							</div>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
