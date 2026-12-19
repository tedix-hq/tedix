import {
	escapeSql,
	normalizeAEDatetime,
	queryAE,
	toAEDatetime,
} from "./analytics-engine-query";

export interface WidgetLifecycleHealth {
	from: string;
	to: string;
	status: "healthy" | "degraded" | "no_data";
	configured: true;
	hasData: boolean;
	latestEventAt: string | null;
	totalEvents: number;
	readyEvents: number;
	sessionAttempts: number;
	failedSessions: number;
	messageSubmissions: number;
	firstTokens: number;
	completedAnswers: number;
	cancelledAnswers: number;
	failedAnswers: number;
	avgReadyMs: number;
	avgSessionMs: number;
	avgFirstTokenMs: number;
	avgAnswerMs: number;
}

export async function getWidgetLifecycleHealthFromAE(
	env: CloudflareEnv,
	organizationId: string,
	from: string,
	to: string,
	installationId?: string,
): Promise<WidgetLifecycleHealth> {
	const result = await queryAE<{
		totalEvents: number;
		readyEvents: number;
		sessionAttempts: number;
		failedSessions: number;
		messageSubmissions: number;
		firstTokens: number;
		completedAnswers: number;
		cancelledAnswers: number;
		failedAnswers: number;
		avgReadyMs: number;
		avgSessionMs: number;
		avgFirstTokenMs: number;
		avgAnswerMs: number;
		latestEventAt: string;
	}>(
		env,
		buildWidgetLifecycleHealthSql(
			env.WIDGET_ANALYTICS_DATASET,
			organizationId,
			from,
			to,
			installationId,
		),
		"widget_lifecycle_health",
	);
	const row = result.data[0];
	const totalEvents = Math.round(Number(row?.totalEvents) || 0);
	const failedSessions = Math.round(Number(row?.failedSessions) || 0);
	return {
		from,
		to,
		status:
			totalEvents === 0
				? "no_data"
				: failedSessions > 0
					? "degraded"
					: "healthy",
		configured: true,
		hasData: totalEvents > 0,
		latestEventAt: normalizeAEDatetime(row?.latestEventAt),
		totalEvents,
		readyEvents: Math.round(Number(row?.readyEvents) || 0),
		sessionAttempts: Math.round(Number(row?.sessionAttempts) || 0),
		failedSessions,
		messageSubmissions: Math.round(Number(row?.messageSubmissions) || 0),
		firstTokens: Math.round(Number(row?.firstTokens) || 0),
		completedAnswers: Math.round(Number(row?.completedAnswers) || 0),
		cancelledAnswers: Math.round(Number(row?.cancelledAnswers) || 0),
		failedAnswers: Math.round(Number(row?.failedAnswers) || 0),
		avgReadyMs: Math.round(Number(row?.avgReadyMs) || 0),
		avgSessionMs: Math.round(Number(row?.avgSessionMs) || 0),
		avgFirstTokenMs: Math.round(Number(row?.avgFirstTokenMs) || 0),
		avgAnswerMs: Math.round(Number(row?.avgAnswerMs) || 0),
	};
}

function buildWidgetLifecycleHealthSql(
	dataset: string,
	organizationId: string,
	from: string,
	to: string,
	installationId?: string,
): string {
	return `SELECT
			SUM(_sample_interval) AS totalEvents,
			SUM(IF(blob1 = 'performance' AND blob2 = 'ready', _sample_interval, 0)) AS readyEvents,
			SUM(IF(blob1 = 'performance' AND blob2 = 'session', _sample_interval, 0)) AS sessionAttempts,
			SUM(IF(blob1 = 'performance' AND blob2 = 'session' AND blob3 = 'failed', _sample_interval, 0)) AS failedSessions,
			SUM(IF(blob1 = 'message_submitted', _sample_interval, 0)) AS messageSubmissions,
			SUM(IF(blob1 = 'first_token', _sample_interval, 0)) AS firstTokens,
			SUM(IF(blob1 = 'answer_completed', _sample_interval, 0)) AS completedAnswers,
			SUM(IF(blob1 = 'answer_cancelled', _sample_interval, 0)) AS cancelledAnswers,
			SUM(IF(blob1 = 'answer_failed', _sample_interval, 0)) AS failedAnswers,
			IF(SUM(IF(blob1 = 'performance' AND blob2 = 'ready', _sample_interval, 0)) = 0, 0.0, SUM(IF(blob1 = 'performance' AND blob2 = 'ready', _sample_interval * double1, 0.0)) / SUM(IF(blob1 = 'performance' AND blob2 = 'ready', _sample_interval, 0))) AS avgReadyMs,
			IF(SUM(IF(blob1 = 'performance' AND blob2 = 'session', _sample_interval, 0)) = 0, 0.0, SUM(IF(blob1 = 'performance' AND blob2 = 'session', _sample_interval * double1, 0.0)) / SUM(IF(blob1 = 'performance' AND blob2 = 'session', _sample_interval, 0))) AS avgSessionMs,
			IF(SUM(IF(blob1 = 'first_token', _sample_interval, 0)) = 0, 0.0, SUM(IF(blob1 = 'first_token', _sample_interval * double1, 0.0)) / SUM(IF(blob1 = 'first_token', _sample_interval, 0))) AS avgFirstTokenMs,
			IF(SUM(IF(blob1 = 'answer_completed', _sample_interval, 0)) = 0, 0.0, SUM(IF(blob1 = 'answer_completed', _sample_interval * double1, 0.0)) / SUM(IF(blob1 = 'answer_completed', _sample_interval, 0))) AS avgAnswerMs,
			MAX(timestamp) AS latestEventAt
		FROM ${dataset}
		WHERE blob4 = '${escapeSql(organizationId)}'
			AND blob7 = 'embedded_widget'
			AND blob9 != ''
			${installationId ? `AND blob9 = '${escapeSql(installationId)}'` : ""}
			AND timestamp >= toDateTime('${escapeSql(toAEDatetime(from))}')
			AND timestamp <= toDateTime('${escapeSql(toAEDatetime(to))}')`;
}
