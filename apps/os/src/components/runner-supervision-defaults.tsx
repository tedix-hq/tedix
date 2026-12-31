import type { ComputerLimits } from "@tedix/api-contract/schemas/computer-limits";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
} from "@/components/kumo/page";
import { SettingsRow, SettingsRows } from "@/components/kumo/settings-row";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { ComputerLimitsRows } from "@/components/computer-limits-rows";
import { computers } from "@/lib/this-computer";

export function SupervisionDefaultsSection({
	policy,
	canEdit,
	canEditMachineWrites,
	busy,
	onUpdate,
	onMachineWritesChange,
	onLimitsChange,
}: {
	policy: OrganizationRunnerPolicy;
	canEdit: boolean;
	canEditMachineWrites: boolean;
	busy: boolean;
	onUpdate: (
		next: { coordinated?: boolean; rules?: string | null },
		onSaved?: () => void,
	) => void;
	onMachineWritesChange: (allow: boolean) => void;
	onLimitsChange: (next: ComputerLimits, onSaved: () => void) => void;
}) {
	const [rulesDraft, setRulesDraft] = useState<string | null>(null);
	const savedRules = policy.rules ?? "";
	const currentRules = rulesDraft ?? savedRules;
	const trimmedRules = currentRules.trim();
	const rulesDirty = trimmedRules !== savedRules;
	const saveRules = (rules: string | null) =>
		onUpdate({ rules }, () => setRulesDraft(null));

	return (
		<SettingsSection aria-label="Connected computers">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Connected computers</SectionTitle>
					<SectionDescription>
						These settings apply when teammates let Tedix use apps on their
						computers.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsRows>
				<SettingsRow
					title="Allow file changes and commands"
					description="Turn off to block changes and commands on all connected computers. When on, each computer’s own permissions apply."
				>
					<Switch
						aria-label="Allow file changes and commands"
						checked={policy.machineWriteMode !== "off"}
						disabled={!canEditMachineWrites || busy}
						onCheckedChange={(checked) =>
							onMachineWritesChange(checked === true)
						}
					/>
				</SettingsRow>
				<SettingsRow
					title={`Share unassigned tasks across ${computers}`}
					description={`Available ${computers} can pick up work that hasn’t been assigned. They try the same AI models in the same order.`}
				>
					<Switch
						aria-label={`Share unassigned tasks across ${computers}`}
						checked={Boolean(policy.coordinated)}
						disabled={!canEdit || busy}
						onCheckedChange={(checked) =>
							onUpdate({ coordinated: checked === true })
						}
					/>
				</SettingsRow>
				<ComputerLimitsRows
					limits={policy.computerLimits}
					canEdit={canEdit}
					busy={busy}
					onSave={onLimitsChange}
				/>
				<SettingsRow
					className="sm:grid-cols-1 sm:[&>[data-slot=setting-row-control]]:justify-self-stretch"
					title="Default instructions for agents"
					description="Enter the ID or short name of a skill. Agents use its instructions unless their computer has its own setting."
				>
					{canEdit ? (
						<form
							className="flex flex-wrap items-center gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								if (!rulesDirty || busy) return;
								saveRules(trimmedRules || null);
							}}
						>
							<Input
								aria-label="Default instructions for agents"
								className="w-full sm:w-80"
								disabled={busy}
								maxLength={120}
								onChange={(event) => setRulesDraft(event.target.value)}
								placeholder="Skill ID or short name (optional)"
								size="sm"
								value={currentRules}
							/>
							<Button
								disabled={!rulesDirty || busy}
								size="sm"
								type="submit"
								variant="outline"
							>
								Save
							</Button>
							{savedRules ? (
								<Button
									disabled={busy}
									onClick={() => saveRules(null)}
									size="sm"
									type="button"
									variant="ghost"
								>
									Clear
								</Button>
							) : null}
						</form>
					) : (
						<Text as="p" role="label" tone="secondary">
							{savedRules ? `Skill in use: ${savedRules}` : "No skill chosen."}
						</Text>
					)}
				</SettingsRow>
			</SettingsRows>
		</SettingsSection>
	);
}
