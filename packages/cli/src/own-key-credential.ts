/** Temporary credentials issued for one Attempt. */
export type OwnKeyCredential =
	| {
			vendor: "aws-bedrock";
			region: string;
			accessKeyId: string;
			secretAccessKey: string;
			sessionToken: string;
	  }
	| RelayCredential;

export type RelayCredential = {
	vendor: "gateway" | "anthropic" | "openai" | "google" | "azure-openai";
	model: string;
	baseUrl: string;
	apiKey: string;
};

export type OwnKeySetupRoute =
	| { vendor: "aws-bedrock"; region: string }
	| Pick<RelayCredential, "vendor" | "model">;

/** An agent that can run a route on an organization's own key or gateway. */
export interface OwnKeyHarness {
	providers: Partial<Record<OwnKeyCredential["vendor"], string>>;
	/** Some agents take a bare model rather than a provider-qualified one. */
	bareModel?: true;
	/** A long-lived setup process needs a local relay before admission. */
	setupRelay?: true;
	env(credential: OwnKeyCredential): NodeJS.ProcessEnv;
	/** Configure the provider for setup without giving it a usable key. */
	setupEnv?(route: OwnKeySetupRoute): NodeJS.ProcessEnv;
}
