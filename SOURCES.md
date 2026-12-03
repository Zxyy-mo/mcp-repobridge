# Sources and Research References

MCP RepoBridge is an independent implementation. The repositories listed here
were used as workflow and design references during early research; this project
does not vendor or copy their source code.

## Repositories

- https://github.com/Zhenyu98/codex-chatgpt-bridge
- https://github.com/Waishnav/devspace
- https://github.com/modelcontextprotocol/typescript-sdk

## MCP docs

- https://modelcontextprotocol.io/specification/2025-06-18/basic/transports

## Docker docs

- https://docs.docker.com/reference/cli/docker/container/run/
- https://docs.docker.com/get-started/docker-concepts/running-containers/sharing-local-files/
- https://docs.docker.com/engine/security/rootless/

## Optional Third-Party Client Ecosystem (Not Bundled)

MCP RepoBridge exposes a standard MCP server (`streamable-http` / `stdio`) and
may generate client configuration snippets for independent third-party tools.
Those tools are maintained separately and are NOT vendored, bundled, or copied
into this repository:

- https://github.com/srbhptl39/MCP-SuperAssistant (MIT License, Copyright (c) 2025 Saurabh Patel) — optional third-party Chrome extension and local proxy (`@srbhptl39/mcp-superassistant-proxy`) for users who want zero-public-exposure local bridging to Gemini Web / AI Studio without enabling `devmode`.
