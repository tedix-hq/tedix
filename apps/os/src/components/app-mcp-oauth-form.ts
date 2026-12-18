import { useForm } from "@tanstack/react-form";
import type { AppMetadata } from "@tedix/api-contract/schemas/app";
import {
	getMcpAppAssignmentConfig,
	type McpAppAssignmentConfig,
} from "@tedix/auth/app-assignment-policy";
import { useMemo } from "react";

export type AuthMode = "public" | "authenticated" | "hybrid" | "proxy-target";

interface McpOAuthFormValues {
	authMode: AuthMode;
	toolScopes: Record<string, string[]>;
	scopeDescriptions: Record<string, string>;
	toolAuthRequirements: Record<
		string,
		{ authRequired: boolean; scopes?: string[] }
	>;
	assignmentConfig: Required<McpAppAssignmentConfig>;
	newScopeInputs: Record<string, string>;
	newScopeKey: string;
	newScopeDesc: string;
}

export function oauthFormValues(
	mcpConfig: AppMetadata["mcpConfig"],
): McpOAuthFormValues {
	return {
		authMode: mcpConfig?.authMode ?? "public",
		toolScopes: mcpConfig?.toolScopes ?? {},
		scopeDescriptions: mcpConfig?.scopeDescriptions ?? {},
		toolAuthRequirements: mcpConfig?.toolAuthRequirements ?? {},
		assignmentConfig: getMcpAppAssignmentConfig(mcpConfig),
		newScopeInputs: {},
		newScopeKey: "",
		newScopeDesc: "",
	};
}

export function useMcpOAuthForm(
	mcpConfig: AppMetadata["mcpConfig"],
	onSubmit: (value: McpOAuthFormValues) => void,
) {
	const defaultValues = useMemo(() => oauthFormValues(mcpConfig), [mcpConfig]);
	return useForm({ defaultValues, onSubmit: ({ value }) => onSubmit(value) });
}

export type McpOAuthSectionForm = Pick<
	ReturnType<typeof useMcpOAuthForm>,
	"store" | "setFieldValue"
>;
