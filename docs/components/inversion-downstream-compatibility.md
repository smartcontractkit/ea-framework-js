# Inversion Downstream Compatibility

Review checklist for framework release and EA rollout.

## Behavior changes for requests without `inverseResponseFields`

- `resultValidator` skips provider error responses; a throwing validator becomes a per-entry 502 while sibling variants still write.

## Behavior

- `PriceEndpoint`/`LwbaEndpoint`: no list keeps response, key, feed ID, and subscriptions unchanged, quote fields included. Inverse variants run `resultValidator` after inversion.
- `inverseResponseFields: ["result"]` returns the inverse result without quote fields. With `bid`, `mid` and `ask` listed, the full quote is inverted after it is validated.
- Custom endpoints/transports: supply `inversionTransform` and `invertibleFields`, set `supportsInversion`, and write via `SubscriptionTransport.writeResults`. Foreground/composite transports and custom cache keys return 400.
- Subscription sets: inverse entries use a separate Redis set and `getAll()` returns the union. Raw and inverse variants share one provider subscription.
- `includes.json`: inverse display pairs keep legacy result-only inversion; `["result"]` composes and cancels. Inverse `bid`, `mid` and `ask` on an inverse pair return 400.
- Validation: the reserved name fails startup; the name in another case returns 400; an empty list is a no-op. Streams cache key and `meta.metrics.feedId` derive from full params.

## Rollout

- Streams shim forwards full `data` and derives EVAL keys from cache key/feed ID. Gate RDD/jobspec on deployed EA version because an older framework silently drops the param; `inverseResponseFields` is a list of field names and changes feed identity. Remove `inverse: true` after migration.
- ICE stays on 2.16.1 and never receives `inverseResponseFields`. An adapter that returns bid/ask/mid on a direct pair returns them without a request param, and declares `invertibleFields: ['result', 'bid', 'mid', 'ask']` to serve the inverse quote; TP/ICAP emit the quote only when both sides exist; Elwood uses `writeResults`.
