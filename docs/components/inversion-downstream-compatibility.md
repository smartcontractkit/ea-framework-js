# Inversion / Bid-Ask Downstream Compatibility

Review checklist for framework release and EA rollout.

## No-flag behavior changes

- `resultValidator` skips provider error responses; a throwing validator becomes a per-entry 502 while sibling variants still write.
- `SseTransport` awaits unsubscribe before subscribe (forced resubscribes put params in both `stale` and `new`). A failed unsubscribe is logged and does not block the subscribe; a failed subscribe retries next cycle.

## Behavior

- `PriceEndpoint`/`LwbaEndpoint`: no flags keeps response, key, feed ID, and subscriptions unchanged; `preserve` keeps quote fields. Inverse variants run `resultValidator` after inversion; bidAsk variants validate the raw quote first.
- `bidAsk` + `quoteFieldsMode: 'opt-in'`: result-only variants stay result-only; bidAsk variants expose bid/ask/mid; inverse bidAsk inverts the full quote.
- Custom endpoints/transports: supply transforms or `supportsBidAsk`, set transport flags, and write via `SubscriptionTransport.writeResults`. Foreground/composite transports and custom cache keys return 400.
- Subscription sets: flagged entries use a separate Redis set and `getAll()` returns the union; streaming resubscribes only affected provider params when bidAsk demand changes.
- `includes.json`: inverse display pairs keep legacy result-only inversion; explicit inversion composes and cancels. `bidAsk` on an inverse pair returns 400.
- Validation: reserved names fail startup; case variants return 400; `false`/`{ enabled: false }` are no-ops. Streams cache key and `meta.metrics.feedId` derive from full params.

## Rollout

- Streams shim forwards full `data` and derives EVAL keys from cache key/feed ID. Gate RDD/jobspec on deployed EA version because mixed frameworks silently drop flags; `inversion` is `{ enabled: boolean } | false`, `bidAsk` is boolean, both change feed identity. Remove `inverse: true` after migration.
- ICE stays on 2.16.1 and never receives `inversion`/`bidAsk`. Tiingo emits WS bid/ask/mid with `supportsBidAsk: true` + `quoteFieldsMode: 'opt-in'`; TP/ICAP emit only when both sides exist; Elwood uses `writeResults`.
