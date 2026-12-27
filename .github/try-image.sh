#!/usr/bin/env bash
# Runs the image the way the Supervisor does (root-owned /data, options.json 0600, no init),
# without any network, and checks that SIGTERM ends it cleanly.
set -euo pipefail
image=$1

try() { # name, options.json, what the log must show
  local name=$1 options=$2 expect=$3 data code
  data=$(mktemp -d)
  echo "$options" > "$data/options.json"
  sudo chown -R root:root "$data"
  sudo chmod 600 "$data/options.json"
  docker run -d --name "$name" --network none -v "$data:/data" "$image" > /dev/null
  for _ in $(seq 30); do
    docker logs "$name" 2>&1 | grep -q "$expect" && break
    sleep 1
  done
  docker stop -t 30 "$name" > /dev/null
  code=$(docker inspect -f '{{.State.ExitCode}}' "$name")
  echo "--- $name (exit $code)"
  docker logs "$name" 2>&1 | tee "/tmp/$name.log"
  sudo ls -la "$data"
  docker rm "$name" > /dev/null
  grep -q "$expect" "/tmp/$name.log"
  grep -q ' stopped$' "/tmp/$name.log"
  if grep -q 'not-a-real' "/tmp/$name.log"; then echo 'the token is in the log'; exit 1; fi
  [ "$code" = 0 ]
}

token=123456:not-a-real-token
try setup "{\"telegram_bot_token\":\"$token\",\"owner_id\":\"\",\"chat_id\":\"\"}" setup_mode
try normal "{\"telegram_bot_token\":\"$token\",\"owner_id\":\"42\",\"chat_id\":\"-1001234567890\"}" "line_start_failed error=LineSessionError"

# Only what the add-on needs may be inside.
docker run --rm --network none --entrypoint sh "$image" -c \
  'cd /app && ls -A && for x in test spike .data node_modules/typescript; do [ ! -e "$x" ] || { echo "unexpected: $x"; exit 1; }; done'
