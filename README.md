# pi-marv

**pi-marv** is a [Pi](https://pi.dev) extension that discovers models from
[marv](https://github.com/mwpastore/marv). Pi's `/thinking` picker and
subagents see the effort levels each route advertises, including `xhigh` and
`max`. No per-model list to maintain.

Pi handles authentication, streaming and the model cache. The extension uses
OpenAI Chat Completions; marv chooses the upstream and handles fallback.

## Install

Tested with Pi 1.10.0 and Node.js 24. From this checkout:

```sh
pi install .
```

Configure `providers.marv` in `~/.pi/agent/models.json`. Point `baseUrl` at the
API root, including `/v1`, not the model-list URL. For example:

```json
{
  "providers": {
    "marv": {
      "baseUrl": "https://marv.example.com/v1",
      "api": "openai-completions",
      "apiKey": "$MARV_API_KEY"
    }
  }
}
```

Use a marv **client** key. Pi's usual credential resolution applies, including
stored keys and environment references. Keep credentials out of the URL.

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
  capped at the context window. Prices are unknown, so Pi's zero cost estimates
  are not a billing record. Use `modelOverrides` for local corrections.

On first use, the extension fetches the catalog before Pi selects a model.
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
