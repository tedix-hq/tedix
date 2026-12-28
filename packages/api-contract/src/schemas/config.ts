/**
 * App Configuration Schemas for oRPC Contracts
 * Zod schemas for app configuration validation
 *
 * Note: Some schemas (AppCapabilitiesSchema, McpConfigSchema, AppMetadataSchema)
 * are duplicated from app.ts with runtime-config specific passthrough behavior.
 */

import * as z from "zod";

// =============================================================================
// BASE ENUMS & SIMPLE SCHEMAS
// =============================================================================

export const SnapshotDomainTypeSchema = z.enum([
	"connect",
	"resource",
	"img",
	"script",
	"style",
	"frame",
	"redirect",
]);

// =============================================================================
// CSP DOMAIN SCHEMAS
// =============================================================================

export const AppToolCspDomainSchema = z.object({
	toolId: z.string(),
	domainType: SnapshotDomainTypeSchema,
	domainUrl: z.string(),
	active: z.boolean().optional(),
});
