# pi-marv

**pi-marv** is a [Pi](https://pi.dev) extension that discovers models from
[marv](https://github.com/mwpastore/marv). Pi's `/thinking` picker and
subagents see the effort levels each route advertises, including `xhigh` and
`max`. No per-model list to maintain.

Pi handles authentication, streaming and the model cache. The extension uses
one provider (`marv`) and OpenAI Chat Completions. The gateway picks upstreams
and fallbacks. Routes that only speak Anthropic Messages aren't listed. Don't
rely on native Messages prompt caching or Responses reasoning replay through
this interface.

## Install

Target: Pi 1.10.0 and Node.js 22.19 or later. From this checkout:

```sh
pi install .
```

Configure `providers.marv` in `~/.pi/agent/models.json`. Point `baseUrl` at the
API root, including `/v1`, not the model-list URL. Prefer HTTPS: the API key is
sent as a bearer token on every request, so a cleartext `http://` URL exposes
it on the network. `http://` is only appropriate for a local or otherwise
trusted test gateway. For example:

```json
{
  "providers": {
    "marv": {
      "baseUrl": "https://marv.example.com/v1",
      "apiKey": "$MARV_API_KEY"
    }
  }
}
```

Use a marv **client** key. Pi's usual credential resolution applies, including
stored keys and environment references. Keep credentials out of the URL.
Pi passes the resolved key to discovery, but not `providers.marv.headers`.
A proxy requiring custom headers on `GET /v1/models` won't work even if chat
requests succeed.

If you already use `pi-models-discovery`, keep the endpoint and credentials but
remove `discoverModels` from `providers.marv`. Only one extension should register
`marv`. Other providers can keep using generic discovery. Remove any manual
`thinkingLevelMap` overrides you want marv to supply instead.

Restart Pi and check the catalog:

```sh
pi --list-models marv
pi --model marv/virtual/coder:xhigh
```

Substitute a route and effort level advertised by your gateway. Use `/thinking`
to inspect the available levels. For `pi-subagents`, set a role's `model` to the
same `marv/...` ID and `thinking` to the desired level in `settings.json`.

## Discovery

The extension reads `data` from marv's [model list](https://github.com/mwpastore/marv/blob/main/docs/model-list.md).
It preserves IDs, including `:local-only` variants, and skips entries whose
advertised dialects exclude OpenAI. It doesn't hide unhealthy models or switch
protocols. Capability metadata comes from `marv_capabilities`, not the nullable
Anthropic `capabilities` field.

- A model advertising `low`, `high`, `max` gets those levels, not `medium` or
  `xhigh`. `off` sends `none` when advertised; otherwise Pi omits the effort
  field. Omission doesn't guarantee that the upstream stops reasoning.
- Explicit `reasoning: false` wins. A reasoning model with no recognized levels
  keeps Pi's standard choices. Unknown reasoning and vision support are not
  assumed. Advertised effort levels describe accepted requests, not measured
  differences in model behavior.
- Known context and output limits take precedence over Pi's defaults. Output is
  capped at the context window. A model marv reports no output cap for inherits
  the context window, and the 128k default window when context is unstated too.
  Prices are unknown, so Pi's zero cost estimates are not a billing record. Use
  `modelOverrides` for local corrections.

### Fetching, caching and failures

Discovery uses `GET {baseUrl}/models` with a 10-second timeout. Responses over
5 MiB or marked `has_more: true` are rejected rather than partially applied.

Pi selects the startup model before its first online refresh. If there's no
matching snapshot, pi-marv tries to populate the cache first, with a separate
3-second budget. Failure leaves the provider registered. Retry with `/model`
when the gateway is back. A successful empty list counts as a snapshot.

Set `PI_MARV_PRIME=0` to skip this startup step. In particular, SDK hosts
with a custom model store should refresh their own runtime before selecting a
model: the extension factory only has access to Pi's default agent directory.
`--offline` skips network discovery. Leave `PI_OFFLINE` unset for normal
operation; Pi's model runtime checks presence, even when the value is `0`.

Subsequent starts can use Pi's `models-store.json`. The TUI refreshes in the
background and when you open `/model`. A failed refresh leaves the last good
catalog available. `pi --offline --list-models marv` checks the saved snapshot
without fetching. Changing the base URL invalidates that snapshot; after changing
keys on the same gateway, refresh the catalog to reflect the new key's scope.

## Development

```sh
npm ci
npm run check
npm test
```

Tests run against a loopback HTTP server and a temporary Pi agent directory.
They need neither a marv deployment nor a real API key.

## License

[Apache License 2.0](LICENSE).

## AI disclosure

Much of pi-marv's code, tests and documentation was written with AI coding
assistants. A human maintainer directs the work, reviews changes and decides
what is merged. Commits with AI involvement typically carry a `Co-Authored-By`
trailer naming the model.
