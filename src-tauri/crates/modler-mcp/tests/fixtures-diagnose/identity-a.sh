#!/bin/sh
# Fake helper with the released package version and a build identity whose
# apply_edits constraint is version 1. Paired with identity-b.sh to prove
# identical package versions with changed schemas remain distinguishable.
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"lowpoly-modler","version":"0.1.0"},"_meta":{"modler/buildIdentity":{"buildId":"1111111111111111","profile":"debug","catalogFingerprint":"aaaaaaaaaaaaaaaa"}}}}'
      ;;
    *'"method":"tools/list"'*)
      echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"inspect_scene","inputSchema":{"type":"object"}},{"name":"apply_edits","inputSchema":{"type":"object","properties":{"dslVersion":{"type":"integer","const":1}}}},{"name":"render_scene","inputSchema":{"type":"object"}},{"name":"export_scene","inputSchema":{"type":"object"}},{"name":"save_project","inputSchema":{"type":"object"}},{"name":"snapshot_project","inputSchema":{"type":"object"}},{"name":"new_project","inputSchema":{"type":"object"}},{"name":"open_project","inputSchema":{"type":"object"}},{"name":"import_model","inputSchema":{"type":"object"}},{"name":"insert_component","inputSchema":{"type":"object"}},{"name":"bake_surface_normals","inputSchema":{"type":"object"}},{"name":"assign_normal_map","inputSchema":{"type":"object"}},{"name":"camera_view","inputSchema":{"type":"object"}},{"name":"get_modeling_reference","inputSchema":{"type":"object"}}]}}'
      ;;
  esac
done
