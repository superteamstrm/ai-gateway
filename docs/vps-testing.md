# Testing on a VPS without a domain (HTTP smoke / staging)

The **plain-HTTP staging path**: the gateway running on a VPS at
`http://<ip>:3000`, no Caddy / TLS / domain. Use it to validate the real
container build, migrations, auth, live fal calls, stats and the operator
CLIs *before* committing to the full production setup (`server-setup.md`).

> **Prereq:** dev stack already up and `curl localhost:3000/health` returns
> `{"status":"ok"}`. If not:
> ```bash
> cd /opt/ai-gateway
> docker compose build
> docker compose up -d --wait postgres redis clickhouse
> docker compose run --rm gateway pnpm migrate:all
> docker compose up -d gateway worker
> ```

---

## 0. Secure the box FIRST (it is a public IP)

The dev compose publishes Postgres (5432), Redis (6379) and ClickHouse
(8123/9000) on `0.0.0.0` with the default `gateway:gateway` creds — on a
public IP that is an open database. **`ufw` does NOT help** — Docker writes
iptables rules that bypass it. Do one of these before anything else:

- **Cloud firewall (recommended).** In the provider console (Vultr →
  Firewall) create a group that allows inbound TCP **22** (SSH) + **3000**
  (gateway) and **drops everything else**, then attach it to the instance.
  Network-level, so it sits above Docker's iptables.
- **Or bind infra to localhost** so only the app is exposed. Create
  `docker-compose.smoke.yml`:
  ```yaml
  services:
    postgres:   { ports: !reset ['127.0.0.1:5432:5432'] }
    redis:      { ports: !reset ['127.0.0.1:6379:6379'] }
    clickhouse: { ports: !reset ['127.0.0.1:8123:8123', '127.0.0.1:9000:9000'] }
  ```
  and add `-f docker-compose.yml -f docker-compose.smoke.yml` to every
  compose command.

## 1. Set a real FAL_API_KEY

`/health` + auth work with a dummy key, but a real `submit`/`upload`
forwards to fal and needs a real key (`<KEY_ID>:<SECRET>` from the fal
dashboard):

```bash
cd /opt/ai-gateway
nano .env                              # FAL_API_KEY=<KEY_ID>:<SECRET>
docker compose up -d gateway worker    # restart to pick it up
```

## 2. Create a project + API key

`/v1/*` requires auth. Create a backend (API-key) project, then a key.

```bash
# 2a. insert a project row, copy the returned UUID
docker exec -it ai-gateway-postgres psql -U gateway -d gateway -c \
  "INSERT INTO projects (name, firebase_aud, status, rate_limit_rpm, notes)
   VALUES ('smoke-test', NULL, 'active', 300, 'VPS smoke')
   RETURNING id;"

# 2b. create an agw_live_ key for that project. Run in a one-shot container
#     so the 'postgres'/'redis' docker-network DNS resolves.
docker compose run --rm gateway pnpm create-api-key \
  --project-id <UUID-from-2a> --label smoke --env live
```

The plaintext `agw_live_...` is printed **once** — copy it. (Cache TTL is
60s, so a freshly created key may take up to a minute to authenticate.)

## 3. Exercise the API

```bash
IP=149.248.39.114
KEY=agw_live_xxxxxxxx

# health (no auth) -> 200
curl -s http://$IP:3000/health

# no / invalid key -> 401
curl -s -o /dev/null -w '%{http_code}\n' http://$IP:3000/v1/stats/me

# submit a job (needs a real FAL_API_KEY) -> 200 with a request id; poll it next
curl -s -X POST http://$IP:3000/v1/queue/submit \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{"provider":"fal","model":"fal-ai/flux/dev","input":{"prompt":"a cat"}}'

# poll status / fetch result (use the request id from submit)
curl -s http://$IP:3000/v1/queue/status/<request_id> -H "Authorization: Bearer $KEY"
curl -s http://$IP:3000/v1/queue/result/<request_id> -H "Authorization: Bearer $KEY"   # 425 if not ready yet

# upload an image (multipart) -> { url, provider }
curl -s -X POST http://$IP:3000/v1/images/upload \
  -H "Authorization: Bearer $KEY" -F "file=@./cat.png"

# per-project usage stats
curl -s "http://$IP:3000/v1/stats/me?period=24h" -H "Authorization: Bearer $KEY"
```

With a **dummy** `FAL_API_KEY`, `submit`/`upload` return a provider error
(5xx) — expected; set a real key (step 1) to test the full path. Auth +
rate-limit + validation (400 on a bad body, 401 without a key) all work
regardless of the fal key.

## 4. Watch what is happening

```bash
docker compose logs -f gateway worker          # structured pino logs
docker compose ps                              # container state
docker exec -it ai-gateway-postgres psql -U gateway -d gateway -c \
  "SELECT id, status, model, cost_usd FROM requests ORDER BY created_at DESC LIMIT 10;"
```

**Optional — metrics/dashboards** (no domain, so SSH-tunnel them; do NOT
open 3001/9090 in the firewall):

```bash
docker compose --profile observability up -d   # prometheus + grafana + alertmanager
# from your laptop:
ssh -N -L 3001:localhost:3001 -L 9090:localhost:9090 root@$IP
# then browse http://localhost:3001 (Grafana) / http://localhost:9090 (Prometheus)
```

## 5. Operator workflows (same CLIs as prod)

```bash
# pricing import — so submits get a non-NULL cost_usd. CSV format: operator-runbook.md.
docker compose run --rm -v /opt/ai-gateway/prices.csv:/tmp/p.csv \
  gateway pnpm sync:pricing-from-csv /tmp/p.csv

# daily billing reconcile — fal invoice total vs our ClickHouse aggregate
docker compose run --rm gateway pnpm reconcile:enter-manual 2026-06-01 12.34
```

## 6. Update loop & teardown

```bash
# after editing code locally:
#   (laptop)  rsync -az --delete --exclude=.git --exclude=node_modules --exclude=.env ./ root@$IP:/opt/ai-gateway/
#   (vps)     docker compose build && docker compose up -d gateway worker

docker compose down        # stop everything (keeps DB volumes)
docker compose down -v     # stop + WIPE Postgres / Redis / ClickHouse data
```

## 7. When ready for real production

Switch to the full path — domain + DNS + Caddy + TLS + the prod overlay and
its required secrets (incl. `GRAFANA_ADMIN_PASSWORD`): follow
`server-setup.md §1–§16`, and/or merge to `main` so push-to-main
auto-deploys (`§15`). The four container-deploy fixes this smoke validated
(tsx as a prod dep, `migrations/` COPY, shared corepack home, `scripts`
node_modules) mean the first real deploy won't trip on them.
