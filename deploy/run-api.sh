#!/bin/sh
set -e
sudo -n docker rm -f kirakira-rosales-api || true
sudo -n docker run -d --name kirakira-rosales-api --restart unless-stopped --network host \
  --env-file /develop/krkr-rosales/app.runtime.env \
  --env SERVER_ENV=production --env LOG_LEVEL=info --env SERVER_LISTEN_HOST=0.0.0.0 \
  --env NODE_EXTRA_CA_CERTS=/run/rosales-tls/dev.crt \
  --mount type=bind,src=/develop/krkr-rosales/certs,dst=/run/rosales-tls,readonly \
  kirakira-rosales:arm64 sh -ec 'export SSL_KEY="$(cat /run/rosales-tls/dev.key)" SSL_CERT="$(cat /run/rosales-tls/dev.crt)"; exec node dist/app.js'
sleep 3
sudo -n docker ps --filter name=kirakira-rosales-api --format '{{.Names}} {{.Status}}'
sudo -n docker logs --tail 30 kirakira-rosales-api
