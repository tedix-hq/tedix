# Gateway sign-in checks

The MCP gateway (`apps/mcp`) asks two questions before it runs a signed-in call:

- Does this person's grant still cover the organizations and scopes in the token?
  `organizations.verifyMultiOrgMcpGrant`
- Is this agent session still active?
  `externalAgentIdentity.resolveSessionAuth`

The gateway refuses a call whose check takes longer than four seconds. The API
is a much larger Worker, and a new instance of it sometimes needed that long to
start. This Worker answers the same two questions and loads nothing else.

The answers come from the API's own procedures (`apps/api/src/http/mcp-grant-app.ts`
and `mcp-session-auth-app.ts`), served by `apps/api/src/gateway-checks.ts`.
Change a rule there and not here. A static import added to any of them makes this
Worker start more slowly.

`POST /wake` loads the grant check and confirms the database schema, without
reading an identity or deciding anything. The gateway sends it when a call
arrives, so a new instance here starts while the gateway is still resolving the
app and verifying the token.

It has no public address. The gateway reaches `GatewayAuthEntrypoint` through its
`GATEWAY_AUTH` service binding. Every other path answers 404, except `/health` on
the default entrypoint.

It needs the core Postgres and three Descope settings: `DESCOPE_PROJECT_ID`,
`DESCOPE_BASE_URL` and `DESCOPE_MANAGEMENT_KEY`, with the same values as the API.

```sh
bun run --cwd apps/gateway-auth type-check
bun run --cwd apps/gateway-auth test:run
bun run logs -- --service gateway-auth --since 20m
```
