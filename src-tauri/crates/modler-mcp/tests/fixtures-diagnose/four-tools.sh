#!/bin/sh
# Fake helper advertising only inspect_scene/apply_edits/render_scene/export_scene.
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake-helper","version":"9.9.9"}}}'
      ;;
    *'"method":"tools/list"'*)
      echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"inspect_scene","inputSchema":{"type":"object"}},{"name":"apply_edits","inputSchema":{"type":"object","properties":{}}},{"name":"render_scene","inputSchema":{"type":"object"}},{"name":"export_scene","inputSchema":{"type":"object"}}]}}'
      ;;
  esac
done
