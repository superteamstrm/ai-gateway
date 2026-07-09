#!/bin/sh
# Render routes.yaml, substituting the ${ALERTMANAGER_*} secret placeholders
# from the container env, then exec Alertmanager on the rendered file.
#
# WHY: Alertmanager has NO native environment-variable expansion — there is
# no `--config.expand-env` flag (passing it crash-loops the container with
# "unknown long flag '--config.expand-env'"). So we do the substitution here
# at startup instead. Secrets stay out of git (only in the host .env);
# `.env` changes take effect on `docker compose up -d --force-recreate
# alertmanager`.
#
# `\${VAR}` is escaped for THIS shell (passes the literal `${VAR}` to sed as
# the match); `${VAR}` on the right is expanded by the shell to the env value
# (the replacement). Delimiter `|` avoids clashing with `/` in Slack URLs.
set -eu

sed \
  -e "s|\${ALERTMANAGER_PAGERDUTY_KEY}|${ALERTMANAGER_PAGERDUTY_KEY}|g" \
  -e "s|\${ALERTMANAGER_SLACK_OPS_URL}|${ALERTMANAGER_SLACK_OPS_URL}|g" \
  -e "s|\${ALERTMANAGER_SLACK_DEV_URL}|${ALERTMANAGER_SLACK_DEV_URL}|g" \
  -e "s|\${ALERTMANAGER_TELEGRAM_BOT_TOKEN}|${ALERTMANAGER_TELEGRAM_BOT_TOKEN}|g" \
  -e "s|\${ALERTMANAGER_TELEGRAM_CHAT_ID}|${ALERTMANAGER_TELEGRAM_CHAT_ID}|g" \
  /etc/alertmanager/routes.yaml > /tmp/routes.yaml

exec /bin/alertmanager --config.file=/tmp/routes.yaml --storage.path=/alertmanager
