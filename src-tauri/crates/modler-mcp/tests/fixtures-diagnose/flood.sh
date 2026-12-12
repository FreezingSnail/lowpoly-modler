#!/bin/sh
# Fake helper flooding stdout with non-matching frames (no response id);
# the diagnostic byte cap must stop it before any result arrives.
while :; do
  echo '{"jsonrpc":"2.0","method":"noise","params":{"padding":"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}}'
done
