import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";

export function SupervisionDefaultsSection({
	policy,
	canEdit,
	canEditMachineWrites,
	busy,
	onUpdate,
	onMachineWritesChange,
}: {
	policy: OrganizationRunnerPolicy;
	canEdit: boolean;
	canEditMachineWrites: boolean;
	busy: boolean;
	onUpdate: (next: { coordinated?: boolean; rules?: string | null }) => void;
	onMachineWritesChange: (allow: boolean) => void;
}) {
	const [rulesDraft, setRulesDraft] = useState<string | null>(null);
	const savedRules = policy.rules ?? "";
	const currentRules = rulesDraft ?? savedRules;
	const rulesDirty = currentRules.trim() !== savedRules;
	const providerCount = Object.keys(
		policy.opencodeSetup?.providers ?? {},
	).length;
	const secretRefCount = Object.keys(
		policy.opencodeSetup?.secretRefs ?? {},
	).length;

	return (
		<SettingsSection aria-label="Machine supervision">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Machine supervision</SectionTitle>
					<SectionDescription>
						Shared supervision settings inherited automatically when teammates
						enable tasks in the Tedix desktop app.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-3">
				<Surface className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line p-3.5">
					<div className="grid gap-0.5">
						<Text as="h4" role="control" weight="medium" tone="strong">
							Allow machine write tools
						</Text>
						<Text as="p" role="caption" tone="secondary">
							Turn this off to block writes and commands on every connected
							machine. When on, each machine uses its own setting.
						</Text>
					</div>
					<Switch
						aria-label="Allow machine write tools"
						checked={policy.machineWriteMode !== "off"}
						disabled={!canEditMachineWrites || busy}
						onCheckedChange={(checked) =>
							onMachineWritesChange(checked === true)
						}
					/>
				</Surface>

				<Surface className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line p-3.5">
					<div className="grid gap-0.5">
						<Text as="h4" role="control" weight="medium" tone="strong">
							Coordinate tasks across connected Macs
						</Text>
						<Text as="p" role="caption" tone="secondary">
							Enrolled runners on teammates’ Macs share unassigned tasks. Each
							task uses the same model choice and fallback order, with no extra
							CLI flags.
						</Text>
					</div>
					<Switch
						aria-label="Coordinate tasks across connected Macs"
						checked={Boolean(policy.coordinated)}
						disabled={!canEdit || busy}
						onCheckedChange={(checked) =>
							onUpdate({ coordinated: checked === true })
						}
					/>
				</Surface>

				<Surface className="grid gap-2.5 rounded-lg border border-kumo-line p-3.5">
					<div className="grid gap-0.5">
						<Text as="h4" role="control" weight="medium" tone="strong">
							Supervision rules skill
						</Text>
						<Text as="p" role="caption" tone="secondary">
							Skill ID or slug loaded into every runner’s operating rules across
							this organization unless a machine sets its own override.
						</Text>
					</div>
					{canEdit ? (
						<form
							className="flex flex-wrap items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (!rulesDirty || busy) return;
								onUpdate({ rules: currentRules });
								setRulesDraft(null);
							}}
						>
							<Input
								aria-label="Supervision rules skill"
								className="w-full sm:w-80"
								disabled={busy}
								maxLength={120}
								onChange={(event) => setRulesDraft(event.target.value)}
								placeholder="Skill ID or slug (optional)"
								size="sm"
								value={currentRules}
							/>
							<Button
								disabled={!rulesDirty || busy}
								size="sm"
								type="submit"
								variant="outline"
							>
								Save rules skill
							</Button>
							{savedRules ? (
								<Button
									disabled={busy}
									onClick={() => {
										setRulesDraft(null);
										onUpdate({ rules: null });
									}}
									size="sm"
									type="button"
									variant="ghost"
								>
									Clear
								</Button>
							) : null}
						</form>
					) : (
						<Text as="p" role="caption" tone="secondary">
							{savedRules ? `Active skill: ${savedRules}` : "None configured"}
						</Text>
					)}
				</Surface>

				{providerCount > 0 || secretRefCount > 0 ? (
					<Surface className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-kumo-line p-3.5">
						<div className="grid gap-0.5">
							<Text as="h4" role="control" weight="medium" tone="strong">
								Shared OpenCode providers and vault references
							</Text>
							<Text as="p" role="caption" tone="secondary">
								Synced automatically when teammates connect OpenCode or sign in
								to their password manager in Tedix Desktop.
							</Text>
						</div>
						<Badge variant="secondary">
							{providerCount} {providerCount === 1 ? "provider" : "providers"} ·{" "}
							{secretRefCount}{" "}
							{secretRefCount === 1 ? "vault reference" : "vault references"}
						</Badge>
					</Surface>
				) : null}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
