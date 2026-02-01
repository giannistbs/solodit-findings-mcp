# Solodit Findings MCP (stdio)

Minimal MCP server for the Cyfrin Solodit Findings API, intended for local Cursor use.

## Setup

```bash
npm install
export SOLODIT_API_KEY="your_api_key"
```

## Build & run

```bash
npm run build
node dist/server.js
```

## Cursor MCP config (example)

```json
{
  "mcpServers": {
    "solodit": {
      "command": "node",
      "args": ["/absolute/path/to/solodit-findigs-mcp/dist/server.js"],
      "env": {
        "SOLODIT_API_KEY": "sk_..."
      }
    }
  }
}
```

## Tool

- `search_findings`
  - Inputs: `page`, `pageSize`, `filters`, `includeContent`, `includeReportText`, `reportTextMaxChars`
  - Returns: trimmed `findings` plus `metadata` and `rateLimit`
  - Default behavior: `includeReportText` is `true` and will fetch + extract full report text

Notes:
- Full report extraction can be slow; keep `pageSize` small or set `includeReportText: false` when you want speed.
- Some sources are JS-rendered and may return very short text; in that case the server adds `report_text_warning`.
- If no report link is provided by Solodit, `report_text_error` will explain why text is missing.

Example request (tool arguments):

```json
{
  "page": 1,
  "pageSize": 20,
  "includeReportText": false,
  "filters": {
    "keywords": "reentrancy",
    "impact": ["HIGH", "MEDIUM"],
    "sortField": "Quality",
    "sortDirection": "Desc"
  }
}
```
