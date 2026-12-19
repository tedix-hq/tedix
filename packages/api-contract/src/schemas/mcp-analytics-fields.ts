/** Positional Analytics Engine columns for inbound MCP and Code Mode activity. */
export const MCP_ANALYTICS_BLOB = {
	eventType: "blob1",
	appId: "blob2",
	appSlug: "blob3",
	organizationId: "blob4",
	toolName: "blob5",
	errorCode: "blob6",
	sessionId: "blob7",
	userId: "blob8",
	tediId: "blob9",
	authType: "blob10",
	executionId: "blob11",
	traceId: "blob12",
	registrationMethod: "blob13",
	clientComponent: "blob14",
	cliVersion: "blob15",
} as const;

export const MCP_ANALYTICS_DOUBLE = {
	success: "double1",
	durationMs: "double2",
	toolInputSize: "double3",
	toolOutputSize: "double4",
	tokensUsed: "double5",
	responseBytesBefore: "double6",
	responseBytesAfter: "double7",
} as const;

export const MCP_ANALYTICS_BLOB_ORDER = [
	"eventType",
	"appId",
	"appSlug",
	"organizationId",
	"toolName",
	"errorCode",
	"sessionId",
	"userId",
	"tediId",
	"authType",
	"executionId",
	"traceId",
	"registrationMethod",
	"clientComponent",
	"cliVersion",
] as const;

export const MCP_ANALYTICS_DOUBLE_ORDER = [
	"success",
	"durationMs",
	"toolInputSize",
	"toolOutputSize",
	"tokensUsed",
	"responseBytesBefore",
	"responseBytesAfter",
] as const;

export const MCP_CODEMODE_ANALYTICS_DOUBLE = {
	success: "double1",
	durationMs: "double2",
	codeLength: "double3",
	toolCount: "double4",
	namespaceCount: "double5",
	// Cost-shape tail — appended so the original five
	// positions keep their meaning in every existing query.
	resultChars: "double6",
	resultTokensApprox: "double7",
	resultTruncated: "double8",
	discoverCalls: "double9",
	discoverParameterRequests: "double10",
	// Token-savings tail. Unused slots stay 0. rpc: chars of the inner tool
	// result the sandbox received (kept out
	// of the model's context). exec: chars of discover.* results this execution
	// received. list: chars of the tools/list or server/discover payload, plus
	// the stored wrapper catalog. exec also fills catalog size/count from the
	// underlying surface; only catalogComplete events supply a full baseline.
	innerResultChars: "double11",
	discoverResultChars: "double12",
	listChars: "double13",
	catalogChars: "double14",
	catalogToolCount: "double15",
	// exec: Dynamic Worker loads this execution started; 0 = worker-free path.
	workerLoads: "double16",
	// exec: double14/15 measure the caller's underlying catalog, not the wrapper.
	catalogComplete: "double17",
} as const;

export const MCP_CODEMODE_ANALYTICS_DOUBLE_ORDER = [
	"success",
	"durationMs",
	"codeLength",
	"toolCount",
	"namespaceCount",
	"resultChars",
	"resultTokensApprox",
	"resultTruncated",
	"discoverCalls",
	"discoverParameterRequests",
	"innerResultChars",
	"discoverResultChars",
	"listChars",
	"catalogChars",
	"catalogToolCount",
	"workerLoads",
	"catalogComplete",
] as const;
