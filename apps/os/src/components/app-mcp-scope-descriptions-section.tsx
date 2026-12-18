import { Plus, Trash } from "@phosphor-icons/react";
import { useStore } from "@tanstack/react-form";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { Input } from "@/components/kumo/input";
import { PageSection } from "@/components/kumo/page";
import { Separator } from "@/components/kumo/separator";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { isImeComposing } from "@/lib/keyboard";
import { AppTabHeader } from "./app-detail-tab-shared";
import type { McpOAuthSectionForm } from "./app-mcp-oauth-form";

export function McpScopeDescriptionsSection({
	form,
	canManage,
}: {
	form: McpOAuthSectionForm;
	canManage: boolean;
}) {
	const scopeDescriptions = useStore(
		form.store,
		(state) => state.values.scopeDescriptions,
	);
	const newScopeKey = useStore(form.store, (state) => state.values.newScopeKey);
	const newScopeDesc = useStore(
		form.store,
		(state) => state.values.newScopeDesc,
	);
	const toolScopes = useStore(form.store, (state) => state.values.toolScopes);
	const descriptions = Object.entries(scopeDescriptions);
	const hasToolScopes = Object.values(toolScopes).some(
		(scopes) => scopes.length > 0,
	);

	function handleScopeDescriptionChange(key: string, value: string) {
		form.setFieldValue("scopeDescriptions", (prev) => ({
			...prev,
			[key]: value,
		}));
	}

	function handleAddScopeDescription() {
		const key = newScopeKey.trim();
		const desc = newScopeDesc.trim();
		if (!key || !desc) return;

		handleScopeDescriptionChange(key, desc);
		form.setFieldValue("newScopeKey", "");
		form.setFieldValue("newScopeDesc", "");
	}

	function handleRemoveScopeDescription(key: string) {
		form.setFieldValue("scopeDescriptions", (prev) => {
			const next = { ...prev };
			delete next[key];
			return next;
		});
	}

	return (
		<PageSection>
			<AppTabHeader
				title="Scope descriptions"
				description="Human-readable descriptions for each scope, shown in the OAuth consent screen when users authorize access."
			/>
			<div className="space-y-4">
				{descriptions.length > 0 && (
					<div className="space-y-2">
						{descriptions.map(([key, desc]) => (
							<Surface key={key} className="flex items-start gap-2 p-3">
								<div className="min-w-0 flex-1">
									<Input
										label={key}
										value={desc}
										disabled={!canManage}
										onChange={(event) =>
											handleScopeDescriptionChange(key, event.target.value)
										}
										size="sm"
									/>
								</div>
								<Button
									type="button"
									aria-label={`Remove description for ${key}`}
									variant="ghost"
									size="icon-sm"
									className="mt-5 text-kumo-danger hover:text-kumo-danger"
									disabled={!canManage}
									onClick={() => handleRemoveScopeDescription(key)}
									icon={<Trash size={14} aria-hidden />}
								/>
							</Surface>
						))}
					</div>
				)}

				<Separator />

				<SettingsForm
					className="gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						handleAddScopeDescription();
					}}
				>
					<Text as="p" role="body" weight="medium" className="m-0">
						Add Scope Description
					</Text>
					<div className="flex flex-col gap-2 sm:flex-row sm:items-end">
						<div>
							<Input
								label="Scope"
								value={newScopeKey}
								disabled={!canManage}
								onChange={(event) =>
									form.setFieldValue("newScopeKey", event.target.value)
								}
								placeholder="e.g., read:data"
								size="sm"
							/>
						</div>
						<div className="min-w-0 flex-1">
							<Input
								label="Description"
								value={newScopeDesc}
								disabled={!canManage}
								onChange={(event) =>
									form.setFieldValue("newScopeDesc", event.target.value)
								}
								placeholder="e.g., Read your account data"
								size="sm"
								onKeyDown={(event) => {
									if (event.key === "Enter" && !isImeComposing(event)) {
										event.preventDefault();
										handleAddScopeDescription();
									}
								}}
							/>
						</div>
						<Button
							type="submit"
							variant="outline"
							size="sm"
							disabled={
								!canManage || !newScopeKey.trim() || !newScopeDesc.trim()
							}
							icon={<Plus size={14} aria-hidden />}
						>
							Add
						</Button>
					</div>
				</SettingsForm>

				{hasToolScopes && descriptions.length === 0 && (
					<Alert variant="warning">
						<AlertDescription>
							You have scopes configured on tools but no descriptions. Add
							descriptions so users understand what they are authorizing.
						</AlertDescription>
					</Alert>
				)}
			</div>
		</PageSection>
	);
}
