export interface AnalyticsAuditActivityRow {
	action: string;
	actorId: string | null;
	actorType: string | null;
	resourceId: string | null;
	timestamp: Date | number | string;
	appId: string | null;
	durationMs: number | string | null;
	errorCode: string | null;
	executionId: string | null;
	traceId: string | null;
	clientId: string | null;
	subjectUserId?: string | null;
	agentTediId?: string | null;
	oauthClientId?: string | null;
	delegationMode?: string | null;
	denialReason?: string | null;
	httpStatus?: number | string | null;
	mcpMethod?: string | null;
	riskTier?: string | null;
}

export interface AnalyticsAuditDrilldownRow {
	id: string;
	action: string;
	actorId: string | null;
	actorType: string | null;
	resourceId: string | null;
	timestamp: Date | number | string;
	durationMs: number | string | null;
	errorCode: string | null;
	traceId: string | null;
	clientId: string | null;
	subjectUserId?: string | null;
	agentTediId?: string | null;
	oauthClientId?: string | null;
	delegationMode?: string | null;
}

export interface AnalyticsFreshnessCountsRow {
	codeExecutions: number | null;
	toolErrors: number | null;
	toolExecutions: number | null;
	totalEvents: number | null;
}

export interface AnalyticsLatestAuditRow {
	action: string;
	durationMs: number | null;
	executionId: string | null;
	namespaceCount: number | null;
	resourceId: string | null;
	timestamp: Date | number | string;
	toolCount: number | null;
	traceId: string | null;
}

export interface AnalyticsRuntimeTraceEvidenceRow {
	traceId: string | null;
	kind: string;
	createdAt?: Date | number | string | null;
	runtimeBackend: string;
	payload: unknown;
}

export interface AnalyticsRationaleEvidenceRow {
	id: string;
	category: string | null;
	outcomeStatus: string | null;
	confidence: number | null;
	evidence: unknown;
	createdAt: string;
	completedAt: string | null;
}
