#!/bin/sh
set -e

# The VLESS UUID is injected at container start via the UUID environment
# variable. Render the real config from the template, then run Xray.
if [ -z "${UUID}" ]; then
  echo "entrypoint: UUID environment variable is not set" >&2
  exit 1
fi

sed "s/__UUID__/${UUID}/g" \
  /usr/local/etc/xray/config.json.template \
  > /usr/local/etc/xray/config.json

exec xray run -config /usr/local/etc/xray/config.json
