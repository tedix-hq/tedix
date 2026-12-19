import { CheckCircle, PencilSimple, Prohibit } from "@phosphor-icons/react";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RoutingTier } from "@tedix/api-contract/schemas/runner-routing";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { useState } from "react";
import { Alert } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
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
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import {
	DEFAULT_EFFORT_SENTINEL,
	EFFORT_LABELS,
	type EffortLevel,
	ROUTING_TIERS,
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

export function TierProviderGridSection({
	policy,
	providers,
	canEdit,
	busy,
	onEditCell,
}: {
	policy: OrganizationRunnerPolicy;
	providers: ProviderSummary[];
	canEdit: boolean;
	busy: boolean;
	onEditCell: (provider: ProviderSummary, tier: RoutingTier) => void;
}) {
	return (
		<SettingsSection aria-label="Models by tier and provider">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Models by tier</SectionTitle>
					<SectionDescription>
						Which model and effort each provider runs for mechanical, general,
						and hard Work.{" "}
						{canEdit
							? "Click any cell to change its model or turn it off."
							: ""}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent>
				<Table containerClassName="rounded-lg border border-kumo-line">
					<TableHeader>
						<TableRow>
							<TableHead className="w-40">Provider</TableHead>
							{ROUTING_TIERS.map((tier) => (
								<TableHead key={tier}>
									{/* Wrapping the description keeps all three tiers inside
									    the Settings column at desktop widths. */}
									<div className="grid min-w-40 gap-0.5 whitespace-normal py-2">
										<span>{TIER_LABELS[tier]}</span>
										<Text as="span" role="caption" tone="secondary">
											{TIER_DESCRIPTIONS[tier]}
										</Text>
									</div>
								</TableHead>
							))}
						</TableRow>
					</TableHeader>
					<TableBody>
						{providers.map((provider) => (
							<TableRow key={provider.id}>
								<TableCell className="align-top">
									<div className="grid gap-0.5">
										<Text
											as="span"
											role="control"
											weight="medium"
											tone="strong"
										>
											{provider.name}
										</Text>
										<Text as="span" role="caption" tone="secondary">
											{provider.statusLabel}
										</Text>
									</div>
								</TableCell>
								{ROUTING_TIERS.map((tier) => {
									const cell = readTierProviderCell(policy, provider.id, tier);
									const label = cell.modelSlug
										? formatModelLabel(
												provider.id,
												cell.modelSlug,
												provider.liveModels,
											)
										: null;
									return (
										<TableCell key={tier} className="align-top p-1.5">
											<Button
												type="button"
												variant="ghost"
												multiline
												disabled={!canEdit || busy}
												onClick={() => onEditCell(provider, tier)}
												aria-label={`Edit ${provider.name} ${TIER_LABELS[tier]} model`}
												className="group flex w-full !flex-col !items-start !justify-start gap-1 rounded-md border border-transparent px-2.5 py-2 text-left enabled:hover:border-kumo-line enabled:hover:bg-kumo-tint"
											>
												{cell.enabled && cell.modelSlug ? (
													<>
														<div className="flex w-full items-start justify-between gap-1.5">
															<Text
																as="span"
																role="control"
																weight="medium"
																tone="strong"
																className="break-all"
															>
																{label}
															</Text>
															{canEdit && (
																<span className="flex h-lh shrink-0 items-center text-kumo-subtle opacity-0 group-hover:opacity-100">
																	<PencilSimple size={14} />
																</span>
															)}
														</div>
														<div className="flex flex-wrap items-center gap-1.5">
															{label !== cell.modelSlug && (
																<Text
																	as="span"
																	role="caption"
																	tone="secondary"
																	className="break-all"
																>
																	{cell.modelSlug}
																</Text>
															)}
															{cell.effort && (
																<Badge variant="secondary">
																	{EFFORT_LABELS[cell.effort] ?? cell.effort}
																</Badge>
															)}
														</div>
													</>
												) : (
													<div className="flex w-full items-center justify-between gap-1.5 text-kumo-subtle">
														<Text as="span" role="caption" tone="secondary">
															Off
														</Text>
														{canEdit && (
															<span className="opacity-0 group-hover:opacity-100">
																<PencilSimple size={14} />
															</span>
														)}
													</div>
												)}
											</Button>
										</TableCell>
									);
								})}
							</TableRow>
						))}
					</TableBody>
				</Table>
			</SettingsSectionContent>
		</SettingsSection>
	);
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
						{TIER_DESCRIPTIONS[tier]}. Saving creates a new runner policy
						revision.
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
