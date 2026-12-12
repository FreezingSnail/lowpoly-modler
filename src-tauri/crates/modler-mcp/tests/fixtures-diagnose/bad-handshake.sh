#!/bin/sh
# Fake helper emitting non-JSON garbage instead of JSON-RPC frames.
while IFS= read -r line; do
  echo "this is not json-rpc at all"
done
