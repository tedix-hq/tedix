export const providerExecutionTransportConstraint =
	"chk_provider_execution_transport";

// IS TRUE rejects UNKNOWN as well as FALSE. Application validation owns model versions.
export const providerExecutionTransportMatches = `(CASE provider
	WHEN 'azure-openai' THEN
		length(provider_resource) BETWEEN 1 AND 300
		AND provider_resource !~ '[^a-zA-Z0-9-]'
		AND provider_origin = 'https://' ||
			translate(provider_resource, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ||
			'.openai.azure.com'
		AND length(request_model) BETWEEN 1 AND 300
		AND deployment = request_model
		AND api_kind IN ('azure-chat', 'azure-responses')
		AND (
			(transport_kind IN ('gateway-https', 'gateway-binding')
				AND length(btrim(gateway_account_id)) > 0
				AND length(btrim(gateway_id)) > 0)
			OR (transport_kind = 'direct-https'
				AND gateway_account_id IS NULL AND gateway_id IS NULL)
		)
	WHEN 'typesafe' THEN
		api_kind = 'typesafe-systemone'
		AND length(btrim(request_model)) > 0
		AND provider_resource IS NULL AND deployment IS NULL
		AND (
			(transport_kind = 'direct-https'
				AND provider_origin = 'https://api.typesafe.ai'
				AND gateway_account_id IS NULL AND gateway_id IS NULL)
			OR (transport_kind = 'cloudflare-ai-https'
				AND provider_origin IS NULL
				AND length(btrim(gateway_account_id)) > 0
				AND length(btrim(gateway_id)) > 0)
		)
	ELSE TRUE
END) IS TRUE`;
