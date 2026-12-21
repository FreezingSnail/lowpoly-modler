#!/bin/sh
# Fake helper that paginates tools/list over two pages via nextCursor.
# Page 1 carries inspect_scene and a mutated apply_edits schema; page 2
# carries the remaining expected tool names with minimal schemas. The
# diagnostic must follow the cursor, collect both pages, and still report
# the schema drift precisely.
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"paginated-helper","version":"1.0.0"}}}'
      ;;
    *'"method":"tools/list"'*)
      case "$line" in
        *'"cursor":"page-2"'*)
          echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"render_scene","inputSchema":{"type":"object"}},{"name":"export_scene","inputSchema":{"type":"object"}},{"name":"save_project","inputSchema":{"type":"object"}},{"name":"snapshot_project","inputSchema":{"type":"object"}},{"name":"new_project","inputSchema":{"type":"object"}},{"name":"open_project","inputSchema":{"type":"object"}},{"name":"import_model","inputSchema":{"type":"object"}},{"name":"insert_component","inputSchema":{"type":"object"}},{"name":"bake_surface_normals","inputSchema":{"type":"object"}},{"name":"assign_normal_map","inputSchema":{"type":"object"}},{"name":"camera_view","inputSchema":{"type":"object"}},{"name":"get_modeling_reference","inputSchema":{"type":"object"}}],"nextCursor":null}}'
          ;;
        *)
          echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"inspect_scene","inputSchema":{"type":"object"}},{"name":"apply_edits","inputSchema":{"type":"object","properties":{"commands":{"type":"array","items":{"type":"object"}}}}}],"nextCursor":"page-2"}}'
          ;;
      esac
      ;;
  esac
done
