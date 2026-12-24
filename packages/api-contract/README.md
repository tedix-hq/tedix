# @tedix/api-contract

**Canonical source for shared types, oRPC contracts, and Zod schemas** for the Tedix API.

## Overview

This package is the **public interface** for API schemas and types. All apps import shared types from here.

```
┌─────────────────────────────────────────────────────────────┐
│  packages/db (Database Layer)                                │
│  SOURCE OF TRUTH: Drizzle schemas, DB types, relations      │
│  CONSUMERS: apps/api, approved storage owners, packages     │
└──────────────────────────┬──────────────────────────────────┘
                           │ imports
                           ▼
┌─────────────────────────────────────────────────────────────┐
│  packages/api-contract (API Layer - PUBLIC)                  │
│  CANONICAL SOURCE FOR:                                       │
│  ├── All shared types (Vertical, LayoutItem, AppCaps)       │
│  ├── All API schemas (Zod request/response validation)      │
│  ├── All oRPC contracts (API definitions)                   │
│  CONSUMERS: All apps (api, os, mcp, widget)                 │
└──────────────────────────┬──────────────────────────────────┘
                           │ imports
              ┌────────────┼────────────┬────────────┐
              ▼            ▼            ▼            ▼
         apps/api       apps/os      apps/mcp-ui  apps/mcp
```

**Key Rule:** Apps should import shared types from `@tedix/api-contract`, not from `@tedix/db`.

## Usage

### Import Schemas

Import from specific schema files (no barrel imports):

```typescript
// CORRECT: Direct path imports
import { AppSchema } from "@tedix/api-contract/schemas/app";
import { VerticalSchema } from "@tedix/api-contract/schemas/app-capabilities";
import {
	PaginationSchema,
	AppIdParamSchema,
} from "@tedix/api-contract/schemas/common";
import { OrganizationSchema } from "@tedix/api-contract/schemas/organization";

// Validate input
const app = AppSchema.parse(data);
const vertical = VerticalSchema.parse("ecommerce");
```

### Import Contracts

Import from specific contract files:

```typescript
// CORRECT: Direct path imports
import { apiContract } from "@tedix/api-contract/contracts/api";
import { appsContract } from "@tedix/api-contract/contracts/apps";

// Use with oRPC implement() - per-contract pattern (matches apps/api)
import { implement } from "@orpc/server";
const os = implement(appsContract).$context<BaseContext>();
```

### Type Inference

`@tedix/api-contract/types` exports one type, `RouterContractClient`. It gives the
type of an oRPC client for a contract. Derive input and output types from the
client's procedures:

```typescript
import type { RouterContractClient } from "@tedix/api-contract/types";
import type { ApiContract } from "@tedix/api-contract/contracts/api";

type ApiClient = RouterContractClient<ApiContract>;

// Input type for create app
type CreateAppInput = Parameters<ApiClient["apps"]["create"]>[0];

// Output type for get app
type AppOutput = Awaited<ReturnType<ApiClient["apps"]["get"]>>;
```

## Package Exports

**Important:** This package uses direct path exports (no barrel files). Import from specific files.

### Schema Exports

| Export                                              | Description                                  |
| --------------------------------------------------- | -------------------------------------------- |
| `@tedix/api-contract/schemas/common`                | Pagination, ID params, responses             |
| `@tedix/api-contract/schemas/app`                   | App schemas (AppSchema, AppVisibilitySchema) |
| `@tedix/api-contract/schemas/app-capabilities`      | App verticals and capabilities               |
| `@tedix/api-contract/schemas/app-mcp-config`        | Stored MCP server configuration              |
| `@tedix/api-contract/schemas/organization`          | Organization schemas                         |
| `@tedix/api-contract/schemas/organization-api-keys` | Organization API key schemas                 |
| `@tedix/api-contract/schemas/config`                | Config validation schemas                    |
| `@tedix/api-contract/schemas/adapters`              | Adapter schemas                              |
| `@tedix/api-contract/schemas/content`               | Content schemas                              |
| `@tedix/api-contract/schemas/layout`                | Layout schemas                               |
| `@tedix/api-contract/schemas/tools`                 | Tool schemas                                 |

### Contract Exports

| Export                                        | Description                          |
| --------------------------------------------- | ------------------------------------ |
| `@tedix/api-contract/contracts/api`           | Combined apiContract with /v1 prefix |
| `@tedix/api-contract/contracts/apps`          | Apps contract                        |
| `@tedix/api-contract/contracts/organizations` | Organizations contract               |
| `@tedix/api-contract/contracts/members`       | Members contract                     |
| `@tedix/api-contract/contracts/content`       | Content contract                     |
| `@tedix/api-contract/contracts/analytics`     | Analytics contract                   |
| `@tedix/api-contract/contracts/secrets`       | Secrets contract                     |
| `@tedix/api-contract/contracts/listings`      | Listings contract                    |
| `@tedix/api-contract/contracts/workflows`     | Workflows contract                   |

### Type Exports

| Export                      | Description                        |
| --------------------------- | ---------------------------------- |
| `@tedix/api-contract/types` | Client type (RouterContractClient) |

## Key Schemas

### Common

- `PaginationSchema` - Pagination params (limit, offset)
- `AppIdParamSchema` - UUID app ID parameter
- `SlugParamSchema` - URL-safe slug parameter
- `SuccessResponseSchema` - Standard success response

### App

- `AppSchema` - Full app entity
- `AppVisibilitySchema` - Visibility enum
- `DiscoveryStatusSchema` - Discovery pipeline status
- `AppStoreStatusSchema` - App Store status

### App MCP config

- `VerticalSchema` - App vertical enum
- `AppCapabilitiesSchema` - App capabilities

### Organization

- `OrganizationSchema` - Organization entity
- `MemberSchema` - Organization member
- `ApiKeySchema` - API key entity from `@tedix/api-contract/schemas/organization-api-keys`

## Design Principles

1. **Canonical source for shared types** - All apps import `Vertical`, `LayoutItem`, `AppCapabilities`, etc. from here
2. **Apps import from here** - Most apps never import from `@tedix/db` (see approved storage owners in `scripts/db-access-exceptions.json`)
3. **Contract-first** - Define schemas before implementation
4. **Type inference** - Use `RouterContractClient` to type clients and derive procedure types
5. **Single source** - No duplicate schemas across packages

## What This Package Provides

| Category                 | Examples                                  | Import Path                                                                         |
| ------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------- |
| **App Schemas**          | `AppSchema`, `AppVisibilitySchema`        | `@tedix/api-contract/schemas/app`                                                   |
| **App Capabilities**     | `VerticalSchema`, `AppCapabilitiesSchema` | `@tedix/api-contract/schemas/app-capabilities`                                      |
| **App MCP Config**       | `McpConfigSchema`                         | `@tedix/api-contract/schemas/app-mcp-config`                                        |
| **Common Schemas**       | `PaginationSchema`, `AppIdParamSchema`    | `@tedix/api-contract/schemas/common`                                                |
| **Layout Schemas**       | `LayoutItemSchema`                        | `@tedix/api-contract/schemas/layout`                                                |
| **Config Schemas**       | `WidgetKey`                               | `@tedix/api-contract/schemas/config`                                                |
| **oRPC Contracts**       | `apiContract`                             | `@tedix/api-contract/contracts/api`                                                 |
| **Individual Contracts** | `appsContract`, `organizationsContract`   | `@tedix/api-contract/contracts/apps`, `@tedix/api-contract/contracts/organizations` |
| **Client Type**          | `RouterContractClient`                    | `@tedix/api-contract/types`                                                         |

## Work Task Contract adapter

Import schemas from `@tedix/api-contract/schemas/task-contract` and adapter
functions from `@tedix/api-contract/utils/task-contract`. `exportWorkTaskContract`
exports an accepted Work snapshot, its version, accepted outcome, description
checkboxes (checked boxes still require verification), capabilities and required
authorities. The caller supplies the admitted resource scope, version-2 terms,
human gates, external runtime registration, expiry and fresh contract ID/nonce. Missing checks
or an accepted outcome fail export. Do not derive human approval from a checked box.

`tedix.task-contract/v2` adds a goal, machine-checkable success criterion, token
and cost budget, remaining delegation depth, error allowance, return format and
deadline (UTC with millisecond precision). The success criterion is a list of paths and expected JSON values;
every comparison must pass. Return format is a strict JSON Schema subset:
an object with typed properties, required keys and `additionalProperties: false`.
Unsupported schema keywords are rejected. For example, a criterion
`{ path: ["reconciled"], equals: true }` requires that boolean in the returned
object. This checks the returned data; independent evidence verification still
establishes whether its claims are true.

Accept root Work with these terms in `acceptanceContract.taskContract` before
starting an Attempt that will delegate. Agent child creation requires the terms
in `CreateWorkItemInput.taskContract`; prose alone is refused. Child depth must
be lower, budgets must fit the parent (including sibling allocations), and error
allowance and deadline cannot increase. Admission rechecks these limits and
pins the terms in an `admission.task_contract` Work event in the admission batch.
The Attempt carries that snapshot in server-owned metadata. The same lease and
heartbeat remain in use, with expiry capped at the pinned deadline.

Successful settlement of such an Attempt requires `metadata.taskResult`:
`{ output: { reconciled: true }, usage: { tokens: 100, costUsd: 0.01 }, errors: 0 }`.
The server validates the output, success comparisons, budget and error allowance
against admission evidence before changing the outcome. Replacing current Work
terms or sending a different snapshot cannot weaken the admitted checks. Existing
nondelegating Work can continue to use its plain accepted outcome.

A local runner shows the agent the required output in its brief. The agent
returns that output as `taskOutput` in its result, and the runner adds what it
measured for that Attempt:

- `usage.tokens` counts new input, cache writes and output. Input read from the
  provider's cache does not count, because every model call reads the whole
  conversation again. It still adds to `usage.costUsd`. The runner uses the same
  count when it stops a run at `budget.maxTokens`.
- `errors` counts earlier Attempts on the same Work version that failed because
  of the agent. Runner and service failures do not count.

A missing or wrong output gets one correction turn. If it is still wrong, or
token use or cost could not be measured, Tedix refuses the result.

`executeTaskContract` passes that contract and signed approvals to an injected
external gateway with the contract digest as its idempotency key. The external
runtime owns its hierarchy and model calls through its own gateway/LiteLLM.
This package has no model client. The mock gateway test is the local adapter
proof; it does not establish compatibility with an external runtime's wire protocol.

`importTaskResult` validates the signed `returnedValue` against the same terms
and verifies Ed25519 signatures, tenant, contract digest, nonce and
the registered runtime/SPIFFE identity. Approval signatures bind the complete
contract digest, gate, human approver, canonical reference and expiry. Trust keys
come from the host's registration, never from the result. A SPIFFE string and
signature alone are not workload attestation: the host must provision trusted
keys using its authenticated runtime identity system.

The kernel implements `assertActive` to check the current canonical Work version,
full admitted contract, scopes, budget, authorities, human gates and cancellation.
It implements `assertApproval` against canonical human decisions and revocation.
Both checks run before dispatch/import and again before storing a new receipt.
The independent verifier returns exactly one outcome with evidence per acceptance
check. Failed checks are stored alongside the original signed runtime claims;
claims cannot turn a failed verification into success or complete Work.

The host implements `TaskReceiptStore` using existing Work evidence storage.
`insertOnce` must atomically persist the receipt and its Work evidence link with
a unique `(orgId, contractId)` key and return the original row on conflict.
Conflicting results are rejected; identical retries return that row without
repeating gateway execution or verification. Concurrent first calls can reach
the gateway with the same idempotency key, which it must honor. Gateway timeout
retries also reuse that key. Never allocate a new contract/nonce just to retry.

No production transport, SPIFFE enrollment, approval issuer or database binding
is installed by this library. The injected services preserve the kernel's existing
admission, cancellation and settlement ownership; receipt import is evidence,
not Work completion or proof of external effects.
