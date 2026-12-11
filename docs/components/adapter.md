# Adapter

The adapter is initialized in the root-level `index.ts` file. It is configured using parameters set by the developer of the particular EA. These parameters are described in the sections below.

For EA's specific to retrieving price data, the framework provides a `PriceAdapter` class that standardizes types and has the added `includes` feature (covered [here](#includes)). The `PriceAdapter` class requires that at least one of the endpoints is a `PriceEndpoint` (covered in the [Endpoints Guide](./endpoints.md)).

## Default Endpoint

The default endpoint parameter is a string set to the name of one of the adapter endpoints. Requests will direct to this endpoint if the `endpoint` input parameter is not specified. The adapter will NOT fallback to this default if an incorrect endpoint name is explicitly defined in the request.

## Custom Settings

The v3 framework allows developers to define env vars that are specific to their EA. They should be defined in the `/config/index.ts` file in the format below.

If the EA does not require any custom env vars, this file can be ignored. Instead using the type `SettingsMap` from `@chainlink/external-adapter-framework/config`, where applicable, would be sufficient.

```typescript
import { AdapterConfig } from '@chainlink/external-adapter-framework/config'

export const config = new AdapterConfig({
  API_KEY: {
    description: '', // Description of the env var
    type: 'string', // What type should the value be
    options: ['foo', 'bar'], // If applicable, a list of valid options this env var could be set to
    default: 'foo', // If applicable, a default value
    validate: {
      meta: {},
      fn: () => {},
    }, // If applicable, a Validator object to validate the env var value. Return an error message for a failed validation, or undefined if it passes.
    required: true, // If the env var should be required. Default = false
    sensitive: false, // Set to false if the env var is safe to show uncensored in logs or telemetry. Default = true
  },
})
```

## Env Var Default Overrides

**Only use if absolutely necessary**

The adapter allows framework level env var defaults to be overriden. Framework level env vars have reasonable defaults already set so this parameter should not be needed for most adapters. Also, it should not be used to override defaults for custom settings since those should be specified directly in the custom settings object.

## Rate Limiting Tiers

Data provider specific rate limit tiers can be specified as one of the adapter parameters. They are defined by seconds, minutes, and/or hours. The tiers would then be selected using the `RATE_LIMIT_API_TIER` env var by setting it to the name of the tier.

## Overrides

Overrides are defined in the `/config/overrides.json` file. They allow input parameters to be overriden from a generic symbol to something more specific for the data provider such as an ID. An example of the format is below.

```json
{
  "adapterName": {
    "ETH": "1234"
  }
}
```

To understand where the overrides are applied, please refer to the [Request Validation & Transformation Diagram](#request-validation--transformation)

## Includes

The includes list, defined in the `/config/includes.json` file, is a parameter only for the `PriceAdapter`. In the v3 framework's current implementation, it is only used for inverses. This feature allows data to be retrieved for the inverse of pairs that a data provider does not support.

The most common example of this is for foreign exchange rates. Some data providers will only support pairs in one direction such as USD/JPY but not JPY/USD. To provide data for both directions, we can add an entry for this pair in the includes list like below. This will allow the adapter to retrieve data for USD/JPY instead and return (1 / result) when the request is for JPY/USD.

```json
[
  {
    "from": "JPY",
    "to": "USD",
    "includes": [
      {
        "from": "USD",
        "to": "JPY",
        "inverse": true
      }
    ]
  }
]
```

To understand where the inverses are applied, please refer to the [Request Validation & Transformation Diagram](#request-validation--transformation)

## Request-driven inversion

Inversion is opt-in per request and applied on the cache-write path:

```json
{
  "endpoint": "forex",
  "data": {
    "base": "USD",
    "quote": "JPY",
    "inversion": {
      "enabled": true
    }
  }
}
```

| Endpoint                       | Fields inverted                                                                                       | Notes                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------- | ---------------------------- |
| `PriceEndpoint` / single-value | `data.result` → `1 / data.result`; top-level `result` mirrored. With `bidAsk: true`, also bid/ask/mid | `data.result` is canonical   |
| `LwbaEndpoint` / quote         | `bid' = 1 / ask`, `ask' = 1 / bid`, `mid' = 1 / mid`                                                  | Missing/invalid `mid` is 502 |

The endpoint response type selects the inversion behavior; requests only enable or disable it. `PriceEndpoint` inverts only `data.result` unless the request also opts into quote fields with `bidAsk: true`; `LwbaEndpoint` always inverts the full quote.

Inversion is atomic: invalid `bid`/`ask`, or a `result`/`mid` outside the quote, makes the whole response 502. Provider errors are never inverted. `bidSize`/`askSize` are swapped; size validity belongs to the asset-class policy (OPDATA-9200).

`resultValidator` runs after inversion and must accept inverted values. A thrown validator on an inverse result becomes a 502; non-inverse writes are unchanged.

### Bid/ask quote fields

`bidAsk` is a separate opt-in request flag. It does not imply inversion. Use it when a price feed should expose `bid` / `ask` / `mid` from the provider:

```json
{
  "endpoint": "forex",
  "data": {
    "base": "XAU",
    "quote": "USD",
    "bidAsk": true
  }
}
```

For an inverted forex feed, use the provider-facing pair and add inversion:

```json
{
  "endpoint": "forex",
  "data": {
    "base": "USD",
    "quote": "CAD",
    "inversion": { "enabled": true },
    "bidAsk": true
  }
}
```

- `bidAsk: true` exposes `data.bid`, `data.ask`, `data.mid`, and the size fields when present. `mid` is synthesized from `result` when the provider omits it; if the provider supplies a different `mid`, the response is 502. Missing or inconsistent bid/ask/mid fails closed with 502.
- `bidAsk: true` + `inversion.enabled`: inverts both the single value and the full quote (`bid' = 1/ask`, `ask' = 1/bid`, `mid' = 1/result`).
- `inversion.enabled` without `bidAsk`: existing single-value behavior. Quote fields are stripped, so the variant is result-only and never exposes provider-direction quotes next to an inverted result. Use `bidAsk: true` when the feed needs both.
- `bidAsk` must be boolean. `false` is a no-op; a non-boolean value, an endpoint without quote support, or a transport without quote support returns 400.
- `bidAsk: true` on an `includes` inverse pair returns 400. Use the provider-facing pair with `inversion` instead. The framework writes the fully inverted observation under the inverse key, and the streams shim passes it through because the provider-facing pair is not an includes inverse.
- `quoteFieldsMode` controls legacy variants:
  - `preserve` (default): keep whatever the transport emitted. Matches EAs that already expose quote fields, such as ICE.
  - `opt-in`: strip quote fields unless the request has `bidAsk: true`. Use this for EAs where bid/ask are new, so existing result-only feeds stay byte-identical even when a bid/ask variant shares the same provider pair. Set it on the endpoint together with the capability flag, e.g. `new ForexPriceEndpoint({ ..., supportsBidAsk: true, quoteFieldsMode: 'opt-in' })`.
- `bidAsk` is part of the cache key and feed ID, so result-only and bid/ask variants have distinct identities. Existing feeds without it are unchanged. A native feed that always emits quote fields keeps its existing identity and does not send `bidAsk`; `preserve` keeps the additive fields for all variants.
- The endpoint must opt in with `supportsBidAsk: true`, and custom transports must set `supportsBidAsk = true`. Otherwise the request returns 400. Transports with `foregroundExecute` and composite transports return 400. A custom `cacheKeyGenerator` returns 400.

### Cache keys and feed IDs

- No `inversion`, `inversion: false`, or `enabled: false`: existing key, feed ID, and `includes.json` behavior. `inversion: null` is rejected.
- Missing or misnamed flags are not silently ignored: `bidask`, `BidAsk`, `Inversion` and other case variants return 400. Use `inversion` and `bidAsk` exactly.
- Enabled: `inversion.enabled` is part of params, so raw and inverse variants have distinct keys and feed IDs.
- Custom `cacheKeyGenerator`: 400, because the custom key may not distinguish variants.

### Transports and rollout

- Subscription transports strip inversion and `bidAsk` config before provider calls, so raw, inverse, and quote variants share one provider subscription. Flagged entries are written to a separate Redis subscription set so older writer pods, which only read the base set, never consume them; the transport's `getAll()` returns the union so TTL refreshes and metrics still see both.
- HTTP, WS, and SSE support inversion and bid/ask. Custom transports must set `supportsInversion = true` and/or `supportsBidAsk = true`, and write through `SubscriptionTransport.writeResults`; direct `responseCache.write` calls leave variant requests timing out. Custom endpoints can pass `inversionTransform` / `bidAskInversionTransform` in their endpoint params instead of mutating the public field.
- Transports with `foregroundExecute` return 400 for inversion and bid/ask.
- With `includes.json`, explicit inversion composes with the includes transform; includes-inverse pairs cancel, so `inversion` on a display-inverse pair returns the provider-facing value. `bidAsk` on an includes-inverse pair returns 400. Use the provider-facing pair for explicit inversion.
- Inversion creates a new feed identity. Upgrade all readers before enabling flags; the separate subscription set protects older writers during the rollout. Older EA builds drop unknown params, so gate jobspec/RDD changes on the deployed version and preflight behavior, not version strings.
- `inversion` and `bidAsk` are reserved input param names/aliases. An endpoint that declares either name fails startup; rename the param. No current EA uses them as domain params.

See [Inversion / Bid-Ask Downstream Compatibility](./inversion-downstream-compatibility.md) for the full consumer and EA rollout matrix.

## Request Transforms

**Only use if absolutely necessary**

Request transforms is an array of functions that allow the transformation of input parameters. The functions are provided with the incoming `AdapterRequest` object that can be altered and passed on to either another function or the rest of the adapter's logic.

Below is an example of a request transform function that uses the incoming request and transforms it by replacing `base` and `quote` with a new `hash` field.

Note: This component should not be used for overrides and inverses.

```typescript
export const requestTransform = (
  req: AdapterRequest<TypeFromDefinition<typeof inputParameters.definition>>,
): void => {
  const base = req.requestContext.data.base
  const quote = req.requestContext.data.quote
  if (base && quote) {
    req.requestContext.data.hash = hash(`${base}${quote}`)
    delete req.requestContext.data.base
    delete req.requestContext.data.quote
  }
}
```

To understand where these transformation apply, please refer to the [Request Validation & Transformation Diagram](#request-validation--transformation)

## Bootstrap Function

**Only use if absolutely necessary**

The bootstrap function is custom logic a developer can specify to run at the startup of the adapter.

One use case, shown below, is to perform validations on combinations of env vars. An error is thrown on failure to halt the adapter startup.

```typescript
export const adapter = new Adapter({
  ...
  bootstrap: async (adapter: Adapter<typeof customSettings>) => {
    if (adapter.config.WS_ENABLED && !adapter.config.WS_API_KEY) {
      throw 'WS_API_KEY is required when WS_ENABLED is set to true'
    }
  },
  ...
})
```

## Request Validation & Transformation

This diagram expands on the `Validation Middleware` section of the `EA v3 Design` diagram in [Basics](../basics.md#ea-v3-design)

```mermaid
flowchart TD
    R((Incoming \nRequest))
    R --> A
    subgraph Validation Middleware
        A["Default Input Validations"] --> B
        B["Custom Input Validations"] --> RC
        RC[Request.requestContext Generation] --> C
        subgraph "Request Transforms (sequential)"
            C["Symbol Overrides Transformations \n (default)"] -.-> D
            D["Custom Request Transforms"] -.-> E
        end
        E["Includes Inverse Transformation \n (in PriceAdapters)"] --> F
        F[Cache Key Generation]
    end
```
