export interface RestRoute {
	method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	path: (args: Record<string, unknown>) => string;
	body?: (args: Record<string, unknown>) => Record<string, unknown> | undefined;
	query?: (args: Record<string, unknown>) => Record<string, string>;
}

export type AuthHeaderCandidate = {
	source: "jwt" | "pat" | "internal";
	headers: Record<string, string>;
};

export type RestCallResult =
	| {
			ok: true;
			status: number;
			text: string;
			json: unknown;
			authSource: AuthHeaderCandidate["source"];
	  }
	| {
			ok: false;
			status: number;
			text: string;
			authSource: AuthHeaderCandidate["source"];
	  };
