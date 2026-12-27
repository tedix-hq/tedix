import { useStore } from "@tanstack/react-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import { useEffect } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { McpAssignmentPolicySection } from "./app-mcp-assignment-policy-section";
import { McpAuthModeSection } from "./app-mcp-auth-mode-section";
import { oauthFormValues, useMcpOAuthForm } from "./app-mcp-oauth-form";
import { McpOAuthRegistrationSection } from "./app-mcp-oauth-registration-section";
import { McpScopeDescriptionsSection } from "./app-mcp-scope-descriptions-section";
import { McpToolAuthSection } from "./app-mcp-tool-auth-section";

interface McpOAuthSettingsProps {
	appId: string;
	mcpConfig?: AppMetadata["mcpConfig"];
	tools?: Array<Pick<AppTool, "id" | "toolId" | "title" | "enabled">>;
	metadata?: AppMetadata | null;
	/** Mirrors the server's `apps:update` gate; false renders read-only. */
	canManage?: boolean;
}

export function McpOAuthSettings({
	appId,
	mcpConfig,
	tools,
	metadata,
	canManage = true,
}: McpOAuthSettingsProps) {
	const queryClient = useQueryClient();
	const updateMutation = useMutation({
		mutationFn: (input: Parameters<typeof osApi.apps.update>[0]) =>
			osApi.apps.update(input),
		onSuccess: () => {
			queryClient.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
	});
	const form = useMcpOAuthForm(mcpConfig, (value) => {
		const updatedMcpConfig = {
			...mcpConfig,
			authMode: value.authMode,
			capabilities: mcpConfig?.capabilities ?? [],
			enforcePolicies: mcpConfig?.enforcePolicies ?? false,
			toolScopes: value.toolScopes,
			scopeDescriptions: value.scopeDescriptions,
			toolAuthRequirements: value.toolAuthRequirements,
			assignmentConfig: value.assignmentConfig,
		};
		updateMutation.mutate({
			appId,
			metadata: { ...metadata, mcpConfig: updatedMcpConfig },
		});
	});
	const authMode = useStore(form.store, (state) => state.values.authMode);
	const isDirty = useStore(form.store, (state) => state.isDirty);
	const usesOAuth = authMode === "authenticated" || authMode === "hybrid";
	const enabledTools = tools?.filter((tool) => Boolean(tool.enabled)) ?? [];

	useEffect(() => {
		form.reset(oauthFormValues(mcpConfig));
	}, [form, mcpConfig]);

	return (
		<div className="space-y-6">
			<McpAuthModeSection
				form={form}
				authMode={authMode}
				usesOAuth={usesOAuth}
				canManage={canManage}
			/>
			<McpAssignmentPolicySection form={form} canManage={canManage} />
			{usesOAuth && <McpOAuthRegistrationSection mcpConfig={mcpConfig} />}
			{usesOAuth && enabledTools.length > 0 && (
				<McpToolAuthSection
					form={form}
					tools={enabledTools}
					canManage={canManage}
				/>
			)}
			{usesOAuth && (
				<McpScopeDescriptionsSection form={form} canManage={canManage} />
			)}

			{isDirty && (
				<div className="flex items-center justify-end gap-3">
					<Button
						variant="ghost"
						onClick={() => form.reset(oauthFormValues(mcpConfig))}
					>
						Discard changes
					</Button>
					<Button
						onClick={() => void form.handleSubmit()}
						disabled={!canManage || updateMutation.isPending}
						loading={updateMutation.isPending}
					>
						Save access settings
					</Button>
				</div>
			)}

			{updateMutation.isError && (
				<Alert variant="destructive">
					<AlertDescription>
						{errorMessage(
							updateMutation.error,
							"Your changes could not be saved. Try again.",
						)}
					</AlertDescription>
				</Alert>
			)}

			{updateMutation.isSuccess && !isDirty && (
				<Alert>
					<AlertDescription role="status" className="text-kumo-success">
						Your changes were saved.
					</AlertDescription>
				</Alert>
			)}
		</div>
	);
}
