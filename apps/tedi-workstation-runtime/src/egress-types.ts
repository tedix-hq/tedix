type EgressDecisionKind = "allow" | "deny";

export type MatchedEgressRoute = {
	id: string;
	ref: string;
	type: "proxy";
};

type WorkstationApiService = {
	fetch(request: Request): Promise<Response>;
};

export type WorkstationRouteBroker = {
	fetch(request: Request): Promise<Response>;
};

export type WorkstationEgressEnv = {
	API_SERVICE?: WorkstationApiService;
	ENVIRONMENT?: string;
	WORKSTATION_EGRESS_PROXY?: WorkstationRouteBroker;
};

export type WorkstationEgressContext = {
	className: string;
	containerId: string;
	params?: unknown;
};

export type EgressDecision = {
	brokerError?: string;
	brokerStatus?: number;
	decision: EgressDecisionKind;
	error?: string;
	host: string;
	injectedHeaderCount?: number;
	method: string;
	protocol: string;
	reason: string;
	route?: MatchedEgressRoute;
};
