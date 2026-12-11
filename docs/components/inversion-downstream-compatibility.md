# Inversion / Bid-Ask Downstream Compatibility

This page lists the consumers of the inversion and bid/ask changes and the tests that pin
their behavior. Use it as the review checklist for the framework release and the EA rollout.

## Behavior changes without flags

These apply to every request, even when `inversion` and `bidAsk` are absent:

- `resultValidator` is skipped for provider error responses. A validator that throws on a
  non-error result becomes a 502 for that entry; sibling variants and the rest of the batch
  are still written.
- `SseTransport` awaits the unsubscribe request before the subscribe request. This is needed
  when a forced resubscribe puts the same provider params in both `stale` and `new`; it also
  means a failed unsubscribe blocks new subscriptions until the next cycle.

## Framework consumers

| Consumer                                              | Contract                                                                                                                                                                                                          | Test                                                                                                                  |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `PriceEndpoint` (all existing EA price feeds)         | Without flags: response, cache key and feed ID unchanged. `preserve` keeps existing quote fields. Error results skip the validator (see above).                                                                   | `test/adapter/downstream-contracts.test.ts` ("PriceEndpoint legacy..."), `test/adapter/inversion-integration.test.ts` |
| `PriceEndpoint` + `bidAsk`                            | Result-only variants stay result-only with `opt-in`; bid/ask variants expose bid/ask/mid; inverse bid/ask inverts the full quote.                                                                                 | `test/adapter/inversion-integration.test.ts` ("bidAsk modes...")                                                      |
| `LwbaEndpoint` (LWBA feeds)                           | Raw response unchanged; inverse inverts bid/ask/mid; missing or non-finite mid is 502 for raw and inverse.                                                                                                        | `test/adapter/downstream-contracts.test.ts` ("LwbaEndpoint..."), `test/adapter/inverse.test.ts`                       |
| Custom `AdapterEndpoint`                              | `inversionTransform` / `bidAskInversionTransform` can be supplied as endpoint params; `supportsBidAsk` opts into the request flag.                                                                                | `test/adapter/downstream-contracts.test.ts` ("custom AdapterEndpoint...")                                             |
| `resultValidator` / `customOutputValidation`          | Non-error raw writes are unchanged. Provider error results skip `resultValidator`; a throwing validator becomes a 502 for that entry. `customOutputValidation` runs on the response path after inversion.         | `test/adapter/downstream-contracts.test.ts`, `test/adapter/endpoint.test.ts`, `test/adapter/inverse.test.ts`          |
| `HttpTransport`                                       | Provider request has no inversion/bidAsk params; one push fans out to raw, inverse and bid/ask cache keys.                                                                                                        | `test/transports/http.test.ts` ("HTTP transport fans out...")                                                         |
| `WebSocketTransport`                                  | Same fan-out and request stripping over a real WS mock.                                                                                                                                                           | `test/transports/websocket.test.ts` ("websocket variants...")                                                         |
| `SseTransport`                                        | Unsubscribe is awaited before subscribe on every cycle, so a forced resubscribe cannot remove live feeds. Responses are unchanged.                                                                                | `test/transports/sse.test.ts` ("SSE unsubscribes before subscribing...")                                              |
| Custom `SubscriptionTransport` / `StreamingTransport` | Must call `writeResults` to fan out; `new`/`stale` deltas may overlap on demand changes and must unsubscribe first. Flagged entries use a separate Redis subscription set; `getAll()` returns the union.          | `test/adapter/inversion-integration.test.ts`, `test/transports/variant-demands.test.ts`                               |
| Composite / foreground transports                     | Inversion and bidAsk return 400.                                                                                                                                                                                  | `test/adapter/inversion-integration.test.ts` ("unsupported...400")                                                    |
| `includes.json` read path                             | Existing inverse display pairs still invert only `result`/`data.result`; bid/ask stay provider-direction until the display feed is migrated.                                                                      | `test/adapter/downstream-contracts.test.ts` ("includes-inverse...")                                                   |
| Request validation                                    | Reserved names fail startup; unsupported endpoint/transport/custom key return 400; case variants such as `bidask` or `Inversion` return 400; `bidAsk: false` and `inversion: false`/`{enabled:false}` are no-ops. | `test/adapter/inversion-integration.test.ts`, `test/adapter/reserved-params.test.ts`                                  |
| Streams shim                                          | The cache key and `meta.metrics.feedId` are both derived from the full request params, so each variant has its own key/feed ID. The shim must forward `inversion` and `bidAsk`; no separate suffix scheme.        | `test/adapter/downstream-contracts.test.ts` ("Streams cache keys...")                                                 |

`bidAsk` on an includes-inverse pair returns 400. `inversion` on an includes-inverse pair
composes with the includes transform: the two inversions cancel, so the response is
provider-facing. Use the provider-facing pair for explicit inversion.

## Streams and rollout consumers

| Consumer         | Required behavior                                                                                                                                                      | Status                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Streams Go shim  | Forward the full `data` body; derive EVAL keys from the cache key/feed ID. Provider-facing + `inversion` + `bidAsk` already matches if the shim forwards it.           | No code change expected; verify the shim does not drop unknown params. |
| RDD / jobspec    | `inversion` must be an object with `enabled` (or `false`); `bidAsk` must be boolean; both change feed identity.                                                        | Gate changes on the EA version that understands the flags.             |
| NOP              | Mixed framework versions silently drop unknown flags. `bidAsk`-only feeds lose quote fields (visible); any `inversion` feed can silently serve the provider direction. | Version inventory/preflight is mandatory before enabling jobs.         |
| Includes cleanup | Remove `inverse: true` entries only after RDD, NOP and the shim are migrated.                                                                                          | Keep `inverse: false` and routing entries.                             |

## External adapters to update before enabling feeds

| Adapter    | Required change                                                                                                                                                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ICE        | Not updated in OPDATA-9163. Stays on framework 2.16.1 and exposes native bid/ask/mid on direct pairs; it ignores the flags. Do not send `inversion` or `bidAsk` to ICE.                                                             |
| Tiingo     | Emit `bid`/`ask`/`mid` from the WS tuple (indices 4/5/7) for the forex endpoint and opt in with `supportsBidAsk: true` + `quoteFieldsMode: 'opt-in'`. The REST transport returns 400 for `bidAsk` unless quote extraction is added. |
| TP / ICAP  | Emit bid/ask/mid only when the provider sends both sides. Mid-only ticks leave the `bidAsk` variant at 502; do not synthesize in v0.                                                                                                |
| Elwood     | Replace direct `responseCache.write` calls on subscribe-error paths with `writeResults`.                                                                                                                                            |
| Finalto    | Excluded from OPDATA-9163; keep `preserve` and do not opt into `bidAsk` yet.                                                                                                                                                        |
| GSR / NCFX | Existing validators keep non-error raw behavior; inversion runs before `customOutputValidation`, so validators see inverted values on inverse variants. Verify range/transform validators accept the inverted value.                |
