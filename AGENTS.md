# AGENTS.md

Notes for coding agents working in this repository (`virtualsms-mcp`, a public MCP server).

## Build and test

```bash
npm ci
npm run build   # tsc, output in dist/
npm test        # vitest run (all src/**/*.test.ts)
```

Run both before opening a pull request. Tests use mocked HTTP; none of them call the live API.

## Layout

- `src/client.ts`: HTTP client for the VirtualSMS API and its error mapping.
- `src/tools.ts`: tool input schemas, tool definitions and handlers (shared by both transports).
- `src/index.ts` (stdio) and `src/http-server.ts` (hosted HTTP): transports that dispatch to the handlers.
- `src/instructions.ts`: the server instructions sent on `initialize`.
- `src/sandbox/mock-http.ts`: the offline sandbox client; keep it in step with `IVirtualSMSClient`.

## Rules

- Keep request bodies backward compatible: new optional inputs are sent only when the caller sets them.
- Do not rename or remove tools; agents and docs depend on the names.
- The version lives in `package.json`; `server.json` and `.plugin/plugin.json` must match it (a test enforces this).
- This repository is public. Write code, comments, commits and pull requests in plain product terms, with no internal names, infrastructure details or ticket references.
- Publishing goes through `scripts/publish.sh` only, after review.
