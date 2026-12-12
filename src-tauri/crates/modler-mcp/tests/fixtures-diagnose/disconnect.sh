#!/bin/sh
# Fake helper answering initialize, then exiting before tools/list.
IFS= read -r line
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"fake-helper","version":"9.9.9"}}}'
exit 0
