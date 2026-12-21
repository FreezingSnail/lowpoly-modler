#!/bin/sh
# Fake helper with the same released package version as identity-a.sh but a
# constraint-only schema change (dslVersion const 2) and a different build
# identity.
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"lowpoly-modler","version":"0.1.0"},"_meta":{"modler/buildIdentity":{"buildId":"2222222222222222","profile":"debug","catalogFingerprint":"bbbbbbbbbbbbbbbb"}}}}'
      ;;
    *'"method":"tools/list"'*)
      echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"inspect_scene","inputSchema":{"type":"object"}},{"name":"apply_edits","inputSchema":{"type":"object","properties":{"dslVersion":{"type":"integer","const":2}}}},{"name":"render_scene","inputSchema":{"type":"object"}},{"name":"export_scene","inputSchema":{"type":"object"}},{"name":"save_project","inputSchema":{"type":"object"}},{"name":"snapshot_project","inputSchema":{"type":"object"}},{"name":"new_project","inputSchema":{"type":"object"}},{"name":"open_project","inputSchema":{"type":"object"}},{"name":"import_model","inputSchema":{"type":"object"}},{"name":"insert_component","inputSchema":{"type":"object"}},{"name":"bake_surface_normals","inputSchema":{"type":"object"}},{"name":"assign_normal_map","inputSchema":{"type":"object"}},{"name":"camera_view","inputSchema":{"type":"object"}},{"name":"get_modeling_reference","inputSchema":{"type":"object"}}]}}'
      ;;
  esac
done
