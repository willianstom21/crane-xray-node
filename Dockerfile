# Crane Cloud node: Xray-core, VLESS + WebSocket on port 8080, path /tk-rail.
# The VLESS UUID is NOT baked into the image; it is injected at container
# start through the UUID environment variable (see entrypoint.sh).

FROM alpine:3.20

ARG XRAY_VERSION=v26.11.9

RUN apk add --no-cache curl unzip ca-certificates \
    && curl -fsSL -o /tmp/xray.zip \
       "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-linux-64.zip" \
    && unzip -o /tmp/xray.zip xray -d /usr/local/bin/ \
    && chmod +x /usr/local/bin/xray \
    && rm /tmp/xray.zip \
    && apk del curl unzip

COPY config.json.template /usr/local/etc/xray/config.json.template
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 8080

ENTRYPOINT ["/entrypoint.sh"]
