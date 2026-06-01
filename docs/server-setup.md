# Server Setup — AI Gateway Production

Operator playbook: bare-metal-style setup of a single VPS from a fresh Ubuntu
image to a working AI Gateway prod deployment.

This is the *exact-commands* layer. Architecture decisions and rationale live
in `ARCHITECTURE.md §13`; if anything below contradicts the architecture doc,
the architecture doc wins and this playbook is wrong.

> **Status:** Stage 12 D1 baseline. Deploy mechanics + CI/CD trigger
> closed in this revision (simple recreate + push-to-main auto-deploy).
> Only the production **domain** remains TBD (operator decision before
> first deploy — see §14 in `ARCHITECTURE.md` open questions list).

---

## 0. Cheat sheet

| Item | Choice | Source |
|---|---|---|
| Provider | Any VPS provider (Hetzner Cloud reference; operator's existing VPS works too) | §13.1 |
| Server spec | 4 vCPU / 8 GB RAM / 80+ GB SSD (NVMe preferred) / public IPv4 | §13.1 |
| OS | Ubuntu 24.04 LTS (or Ubuntu 22.04 / Debian 12 if pinned) | §13.1 |
| Region | Operator pick — closest to the bulk of pilot traffic | operator pick |
| Domain | `api.<TBD>.tld` | §14 open |
| DNS | Any DNS provider (registrar / Cloudflare / hosting-provider) | Stage 12 D1 |
| TLS | Caddy auto-Let's Encrypt | Stage 12 D1 |
| Secrets | `.env` on host, edited manually via SSH | Stage 12 D1 |
| Backups | Backblaze B2 (S3-compatible, $0.005/GB) — R2 / Hetzner Storage Box are documented alternates | Stage 12 D1 |
| Sentry | Single project, environment tag splits prod/staging | Stage 12 D1 |
| PagerDuty | placeholder until first incident drill | Stage 12 D1 |
| Deploy mechanics | Simple recreate (5-10s downtime); migrate to rolling later (TODO #45) | Stage 12 D1 |
| CI/CD trigger | PR checks required + push to main → auto-deploy | Stage 12 D1 |

---

## 1. Provision the VPS

Two paths — pick one.

### 1A. Operator already has a VPS

Use the existing VPS if it meets the spec table in §0:

```bash
# Verify spec on the existing box.
ssh root@<server-ip>
nproc                            # expect >= 4
free -h | awk '/^Mem:/ {print $2}'   # expect >= 7.5 GiB
df -h /                          # expect >= 80 GB available on root or a mounted data disk
lsb_release -a                   # expect Ubuntu 22.04+ or Debian 12+
```

If anything fails, either resize the VPS at the provider or fall back
to path 1B.

**Firewall:** make sure the provider firewall (or host `ufw`) allows
inbound on:

- TCP 22 (SSH) — restrict to operator IP allowlist if the provider
  supports it.
- TCP 80 + 443 (HTTP/HTTPS).

Block everything else. Postgres / Redis / ClickHouse / Prometheus /
Grafana / Alertmanager bind to the docker network only — they are
**never** exposed to the public internet (see §10 production
compose overlay).

### 1B. Fresh Hetzner Cloud server (reference path)

1. Hetzner Cloud Console → New project `ai-gateway` → Add Server.
2. Image: **Ubuntu 24.04**.
3. Type: **CPX31** (4 vCPU AMD, 8 GB RAM, 160 GB NVMe — matches the
   §0 spec table).
4. Location: Falkenstein (fsn1) unless pilot traffic is geo-locked
   elsewhere.
5. Networking: **IPv4 + IPv6**, both enabled.
6. SSH keys: upload the operator's `~/.ssh/id_ed25519.pub`. **No
   password login.**
7. Firewall: create `ai-gateway-public` rule set with the same
   inbound rules as 1A.
8. Confirm + wait for boot.

```bash
ssh root@<server-ip>
# First login. Expected: Ubuntu 24.04 banner, no password prompt.
```

---

## 2. Base hardening (10 minutes)

```bash
# Create a non-root operator user.
adduser --disabled-password --gecos '' deploy
usermod -aG sudo deploy
mkdir -p /home/deploy/.ssh
cp /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
chown -R deploy:deploy /home/deploy/.ssh
chmod 700 /home/deploy/.ssh
chmod 600 /home/deploy/.ssh/authorized_keys

# Disable root SSH + password auth.
sed -i 's/^#*PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sed -i 's/^#*PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
systemctl restart ssh

# Patch + unattended-upgrades for security only.
apt-get update && apt-get upgrade -y
apt-get install -y unattended-upgrades fail2ban
dpkg-reconfigure -plow unattended-upgrades  # accept defaults

# Verify: log out, log back in as deploy.
exit
ssh deploy@<server-ip>
sudo -v   # password? none configured. exit code 0 expected.
```

---

## 3. Docker engine + Compose plugin

```bash
sudo apt-get install -y ca-certificates curl gnupg
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
  https://download.docker.com/linux/ubuntu $(lsb_release -cs) stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null

sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

sudo usermod -aG docker deploy
# log out + back in for group membership to apply
exit
ssh deploy@<server-ip>
docker compose version   # expect: Docker Compose version v2.x
```

---

## 4. DNS

> Domain choice is **TBD** (§14 open question). Pick before this step.

Any DNS provider works. The only contract: `api.<domain>` (and
`grafana.<domain>` if you expose Grafana publicly per §5) must
resolve to the server's public IPv4. Caddy auto-LE then issues
certs over HTTP-01 challenge on port 80.

Pick whichever path matches your provider:

### 4A. Generic registrar DNS (Namecheap, GoDaddy, REG.RU, etc.)

1. Log in to the registrar's DNS panel.
2. Add records on the root zone:
   - `A    api      <server-ipv4>    TTL 300`
   - `AAAA api      <server-ipv6>    TTL 300`   (skip if no IPv6)
   - Optional: `A grafana <server-ipv4>` if exposing Grafana publicly.
3. TTL 300 (5 min) is short enough to swap IPs quickly during
   provider migration.

### 4B. Cloudflare (optional — only if you want Cloudflare's DNS UI)

1. Cloudflare → Add Site → enter root domain.
2. Update domain registrar nameservers to Cloudflare's.
3. DNS records:
   - `A   api    <server-ipv4>   DNS only (grey cloud)`
   - `AAAA api   <server-ipv6>   DNS only (grey cloud)`
   - **Grey cloud, not orange.** We rely on Caddy auto-LE;
     orange-cloud proxy would require Cloudflare origin certs +
     Real IP restoration (CF-Connecting-IP). Defer until DDoS
     becomes a real concern. Documented in TODO #47 (future).

### Verification (any provider)

```bash
dig +short api.<domain>
# expect: <server-ipv4>, propagation usually < 1 minute.
```

---

## 5. Reverse proxy — Caddy

We run Caddy as a docker service (defined later in `docker-compose.prod.yml`)
so its config lives next to the app config. The host doesn't install Caddy
as a system package.

`Caddyfile` lives at `/opt/ai-gateway/ops/caddy/Caddyfile`:

```caddy
{
    # Global options. ACME email used for Let's Encrypt account.
    email ops@<TBD>.tld
}

api.<TBD>.tld {
    # Logs go to stdout → docker logs caddy → pino-compatible if needed.
    log {
        output stdout
        format json
    }

    # Reverse proxy to the gateway service. Single upstream today
    # (Compose DNS gives one name → one container); multi-upstream
    # wiring lands in TODO #45 alongside the deploy script change.
    # Caddy still health-checks actively so a dead gateway is
    # detected within `health_interval`.
    reverse_proxy gateway:3000 {
        # Stage 12 C3: /health/ready probes DB + Redis + ClickHouse.
        # Caddy pulls gateway from rotation if ANY dep is down, not
        # just on gateway process death.
        health_uri /health/ready
        health_interval 5s
        health_timeout 2s
        health_status 200
        # On unhealthy: 30s cooldown before retry.
        fail_duration 30s
        max_fails 3
    }

    # /metrics is bypassed at app layer (no auth) but blocked here at the
    # edge — Prometheus scrapes inside the docker network, not from
    # internet.
    @metrics path /metrics /v1/metrics
    respond @metrics 404

    # Health check endpoints stay public — load balancers + uptime
    # checkers need them.
}

# Grafana behind Caddy basic auth, separate hostname so app and ops
# traffic are visually separated in logs.
grafana.<TBD>.tld {
    basic_auth /* {
        # Generate with: caddy hash-password
        # (Directive renamed from `basicauth` in Caddy 2.7 — shipped
        # Caddyfile pins basic_auth; doc sample updated to match.)
        admin <bcrypt-hash-from-caddy-hash-password>
    }
    reverse_proxy grafana:3000
}
```

**Decisions documented here:**

- **Single upstream `gateway:3000`** — Docker Compose DNS gives one
  hostname per service, not `gatewayN` per replica. Even when we add
  `replicas: 2` (TODO #45) Caddy's `reverse_proxy gateway:3000`
  resolves DNS at request time and balances across the container
  IPs. No Caddyfile change needed to go multi-replica; only the
  deploy script changes. (Earlier drafts had `gateway1:3000
  gateway2:3000`, which would not have worked under plain Compose.)
- `health_uri /health/ready` — Stage 12 C3 ships the real readiness
  probe (DB + Redis + ClickHouse reachability, 100ms per-dep
  timeout). Caddy pulls gateway out of rotation if any dep is down,
  not just on gateway process death. The lightweight `/health`
  liveness route still exists for less-strict callers (e.g. uptime
  pingers that don't need to know about DB outages).
- `respond @metrics 404` blocks `/metrics` at the edge. Defense in
  depth — the app doesn't auth `/metrics` (§11.6) but the edge does.

---

## 6. Application deployment directory

```bash
sudo mkdir -p /opt/ai-gateway
sudo chown deploy:deploy /opt/ai-gateway
cd /opt/ai-gateway

# Clone repo OR pull pre-built docker images. Decision deferred to D1.
# Below uses the clone-and-run-from-source path (simplest, slow first
# deploy). Image-based deploy will be in a follow-up doc once CI is wired.
git clone https://github.com/<org>/ai-gateway.git .
git checkout main
```

---

## 7. Production `.env`

```bash
cd /opt/ai-gateway
cp .env.example .env
chmod 600 .env
nano .env
```

Fill in **at minimum**:

```bash
NODE_ENV=production
LOG_LEVEL=info

# DB connection strings — point at the docker-network service names, not
# localhost. Inside the docker network they resolve to the container IPs.
POSTGRES_URL=postgres://gateway:<PROD_DB_PASSWORD>@postgres:5432/gateway
CLICKHOUSE_URL=http://gateway:<PROD_CH_PASSWORD>@clickhouse:8123/gateway
REDIS_URL=redis://redis:6379/0

# fal.ai
FAL_API_KEY=<KEY_ID>:<SECRET>

# Observability
PROMETHEUS_METRICS=1
WORKER_METRICS_PORT=9100
SENTRY_DSN=<paste-from-Sentry-wizard>
SENTRY_ENVIRONMENT=production
GIT_SHA=<set-by-deploy-script>

# Alertmanager secrets (Stage 12 D1.1). Empty defaults are fine —
# Alertmanager loads the config but firing alerts fail loudly on
# first delivery attempt. Fill in once PagerDuty + Slack are wired
# (see §13 below).
ALERTMANAGER_PAGERDUTY_KEY=
ALERTMANAGER_SLACK_OPS_URL=
ALERTMANAGER_SLACK_DEV_URL=

# Public health-check URL for deploy.sh post-deploy smoke. Full URL
# WITHOUT trailing /health — the script appends it. Example:
#   PROD_API_URL=https://api.example.com
PROD_API_URL=

# Reverse proxy + dashboards (Caddy + Grafana). ALL REQUIRED — the
# prod overlay fail-closes (${VAR:?...}), so the FIRST `compose up`
# (§8/§9) aborts with a pointed error if any is unset. See §5 + §10.
API_DOMAIN=api.<TBD>.tld
GRAFANA_DOMAIN=grafana.<TBD>.tld
ACME_EMAIL=ops@<TBD>.tld
# Caddy basic-auth hash gating Grafana at the edge.
# Generate: docker run --rm caddy:2.8 caddy hash-password
GRAFANA_ADMIN_PASSWORD_HASH=<bcrypt-hash>
# Grafana's OWN admin login password — distinct from the Caddy hash
# above. The prod overlay sets GF_SECURITY_ADMIN_PASSWORD from this and
# disables anonymous Viewer (dev defaults to admin/admin + anon).
GRAFANA_ADMIN_PASSWORD=<strong-unique-password>

# Worker tunables — leave defaults unless investigating
```

**Database passwords:** generate fresh per environment.

```bash
openssl rand -base64 24
```

These are used by:

- `POSTGRES_PASSWORD` env var on the postgres container (set in
  `docker-compose.prod.yml`, value matches what you put in `POSTGRES_URL`).
- Same for ClickHouse via `CLICKHOUSE_PASSWORD`.

**Never commit `.env`.** `.gitignore` already covers it. Verify:

```bash
git check-ignore -v .env   # expect: .gitignore:N:.env  .env
```

---

## 8. Bring up infrastructure layer

```bash
docker compose --profile observability up -d postgres redis clickhouse
docker compose --profile observability ps
# all three should show `healthy` within 60s.
```

Run migrations BEFORE starting the app processes:

```bash
docker compose run --rm gateway pnpm migrate:all
# expected: postgres + clickhouse migrations both run to head.
```

---

## 9. Bring up the app + observability stack

```bash
docker compose --profile observability up -d
docker compose ps
```

Expected services up:
`postgres`, `redis`, `clickhouse`, `gateway`, `worker`, `prometheus`,
`alertmanager`, `grafana`, `caddy` (caddy added in `docker-compose.prod.yml`
overlay — see §10).

Smoke:

```bash
curl https://api.<TBD>.tld/health
# expect: 200 OK, body {"status":"ok"}

curl -s https://api.<TBD>.tld/v1/queue/submit  # without auth
# expect: 401 AUTH_FAILED (auth plugin working)
```

---

## 10. Production compose overlay

We don't edit `docker-compose.yml` (the dev file). We add an overlay:

`/opt/ai-gateway/docker-compose.prod.yml` — production-only deltas:

> **The canonical version lives in git at the repo root** —
> `docker-compose.prod.yml`. Always copy from there rather than
> from the snippet below; the snippet is illustrative + may drift.
> Reviewer-caught-and-fixed-in-C1.1 footguns are marked inline.
>
> **Note:** every prod service carries `restart: unless-stopped`
> (self-heal on crash / host reboot) — shown on `grafana` + `caddy`
> below, applied to all services in the canonical file.

```yaml
# Capped JSON log driver — without this Docker's default driver
# grows unbounded and a pilot-year of pino logs eats tens of GB.
x-logging: &default-logging
  driver: json-file
  options:
    max-size: '100m'
    max-file: '5'

services:
  postgres:
    # !reset is REQUIRED — `ports: []` alone is APPEND, not REPLACE,
    # and dev compose's `ports: ['5432:5432']` would leak through.
    # `pnpm test:compose-prod` is the regression test for this class.
    ports: !reset []
    logging: *default-logging

  redis:
    ports: !reset []
    logging: *default-logging

  clickhouse:
    ports: !reset []
    logging: *default-logging

  gateway:
    # Single replica today. TODO #45 (rolling deploy) bumps this to
    # 2 AND requires the deploy script to know how to drain replicas
    # one at a time. Don't try to scale via `--scale gateway=N`
    # until the script lands — Caddy is configured for one upstream
    # and `container_name` in dev compose would collide.
    ports: !reset []   # No host port — Caddy reaches it via docker DNS.
    logging: *default-logging
    # Override the dev compose's hardcoded POSTGRES_URL / REDIS_URL /
    # CLICKHOUSE_URL so the operator's .env values win on prod.
    # Compose merge semantics: `environment:` overrides `env_file:`,
    # so the dev URLs would otherwise leak into `docker compose run`.
    environment:
      POSTGRES_URL: null
      REDIS_URL: null
      CLICKHOUSE_URL: null
    healthcheck:
      test: ['CMD', 'wget', '--no-verbose', '--tries=1', '--spider', 'http://127.0.0.1:3000/health/ready']
      interval: 5s
      timeout: 3s
      retries: 10
      start_period: 30s

  worker:
    # SINGLETON. Stage 12 D1 decision I: running ≥2 workers would
    # re-fire every scheduled job (poll-stale-jobs would double-poll
    # fal, flush-stats would double-flush). The constraint is
    # enforced here. DO NOT run `docker compose up -d --scale
    # worker=N` — multi-worker support is Stage 14+ work.
    ports: !reset []   # metrics scraped via docker DNS
    logging: *default-logging
    environment:
      POSTGRES_URL: null
      REDIS_URL: null
      CLICKHOUSE_URL: null

  prometheus:
    # No host port. Grafana reaches it via docker DNS.
    ports: !reset []
    logging: *default-logging

  alertmanager:
    ports: !reset []
    logging: *default-logging

  grafana:
    # Reached via Caddy basic auth. No direct host port.
    ports: !reset []
    logging: *default-logging
    restart: unless-stopped
    # Lock down the dev defaults (admin/admin + anonymous Viewer): the
    # operator-set login password is REQUIRED (fail-closed) and
    # anonymous access is off. Distinct from the Caddy basic-auth hash
    # below — this is Grafana's own admin login.
    environment:
      GF_SECURITY_ADMIN_PASSWORD: ${GRAFANA_ADMIN_PASSWORD:?GRAFANA_ADMIN_PASSWORD must be set in /opt/ai-gateway/.env — Grafana admin login (not the Caddy hash)}
      GF_AUTH_ANONYMOUS_ENABLED: 'false'

  caddy:
    image: caddy:2.8
    container_name: ai-gateway-caddy
    restart: unless-stopped
    logging: *default-logging
    ports:
      - '80:80'
      - '443:443'
    # Fail-CLOSED env-guards. `${VAR:?msg}` aborts compose with an
    # actionable error if the var is unset or empty. Prevents the
    # "operator forgot .env → Caddy boots on plain :80 → publicly-
    # exposed gateway accepting any Host" silent foot-gun. CI must
    # inject dummy values for `caddy validate` / `test:compose-prod`.
    environment:
      API_DOMAIN: ${API_DOMAIN:?API_DOMAIN must be set in /opt/ai-gateway/.env — see §7}
      GRAFANA_DOMAIN: ${GRAFANA_DOMAIN:?GRAFANA_DOMAIN must be set in /opt/ai-gateway/.env — see §7}
      ACME_EMAIL: ${ACME_EMAIL:?ACME_EMAIL must be set in /opt/ai-gateway/.env — used as LE registration / expiry notification address}
      GRAFANA_ADMIN_PASSWORD_HASH: ${GRAFANA_ADMIN_PASSWORD_HASH:?GRAFANA_ADMIN_PASSWORD_HASH must be set in /opt/ai-gateway/.env — generate with `docker run --rm caddy:2.8 caddy hash-password`}
    volumes:
      - ./ops/caddy/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
    depends_on:
      gateway:
        # service_healthy (not service_started) so Caddy doesn't
        # start sending traffic to a gateway that's still booting.
        # Avoids the "first 30s of post-boot 502" window. Requires
        # the gateway healthcheck block above.
        condition: service_healthy

volumes:
  caddy-data:
  caddy-config:
```

Daily operations use:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile observability up -d
```

Wrap this in `/opt/ai-gateway/ops/scripts/up.sh` so operators never type
the long form.

---

## 11. Backups

**Default target: Backblaze B2.** All backups go to an S3-API-
compatible object store; B2 is the cheapest such option for
backup-heavy workloads ($0.005/GB storage, no per-request egress
fee until restore). Documented alternates at the bottom of this
section.

### 11.1 Backblaze B2 bucket setup (one-time)

1. Sign up at backblaze.com (B2 Cloud Storage tier).
2. B2 dashboard → Buckets → Create Bucket:
   - Name: `ai-gateway-backups` (must be globally unique; prefix
     with org name if taken).
   - Files in Bucket: **Private**.
   - Object Lock + Encryption: defaults are fine for MVP.
3. App Keys → Add a New Application Key:
   - Allow access to: `ai-gateway-backups` only (scope-limited).
   - Type: Read and Write.
   - Save `keyID`, `applicationKey`, `endpoint` (e.g.
     `s3.us-west-002.backblazeb2.com`). The keyID is shown once
     — store immediately in the operator's password manager.
4. Lifecycle rules: Bucket settings → Lifecycle Settings → "Keep
   only the last version for X days" → 30 days. This automates
   the retention pruning.

### 11.2 rclone setup on the host

```bash
sudo apt-get install -y rclone
rclone config
```

Interactive answers:
- New remote name: `b2`
- Storage type: `5` (Backblaze B2)
- account: `<keyID from §11.1>`
- key: `<applicationKey from §11.1>`
- hard_delete: `false` (default — lets lifecycle handle expiry)

Verify:

```bash
rclone lsd b2:
# expect: -1 ... ai-gateway-backups
```

### 11.3 Daily Postgres backup

Stage 12 C4 shipped this as the canonical artifact at
`ops/scripts/backup-pg.sh` (referenced from cron in §11.5). Read
the file in git for the live source. Outline:

  - Pre-condition: `[[ -f /opt/ai-gateway/.env ]]` — fail-loud if
    missing.
  - Grep-extract `B2_BACKUP_BUCKET` from `.env` (NOT `source .env`
    — would mangle bcrypt hashes in other vars per C1.1 B-2).
  - `pg_dump | gzip | rclone rcat b2:${BUCKET}/postgres/pg-${STAMP}.sql.gz`
    — STREAMING. No `/tmp` staging (the 8 GB box's tmpfs cap would
    OOM on multi-GB dumps).
  - `set -o pipefail` propagates pg_dump errors so rclone-success
    doesn't mask a failed dump.

B2 lifecycle rule (§11.1) handles 30-day retention automatically.

### 11.4 Weekly ClickHouse backup

Stage 12 C4 picks **option (a) `BACKUP TO S3(...)` direct** —
ClickHouse writes the .zip artifact straight to B2 via the per-
statement S3 URL + credentials. No rclone, no local staging.
Decision rationale + alternatives evaluated in
`ARCHITECTURE.md §13.7` (closes TODO #46).

Canonical artifact: `ops/scripts/backup-ch.sh`. Outline:

  - Pre-condition + grep-extract: `B2_BACKUP_BUCKET`, `B2_ENDPOINT`,
    `B2_ACCESS_KEY_ID`, `B2_APPLICATION_KEY` from `.env`.
  - Compose the full S3 URL:
    `${B2_ENDPOINT}/${B2_BACKUP_BUCKET}/clickhouse/ch-${STAMP}.zip`
    (object name `ch-…` mirrors pg's `pg-…` per C4.1 H-3 — tech-name
    consistency makes `rclone ls` output scannable).
  - Issue `BACKUP DATABASE gateway TO S3(...)` via
    **stdin heredoc** to `clickhouse-client` — keeps credentials
    off `ps aux` output. They DO appear in CH's `query_log` if
    enabled — acceptable for pilot (operator-only host access;
    query log not externally shipped).

No staging on the host, so no `/var/lib/clickhouse/backups/`
volume needed and no CH config XML to maintain. The trade-off vs
option (b) `clickhouse-backup` CLI: less clear error attribution
between "dump failed" and "upload failed" (both surface in CH
server logs as one BACKUP statement failure). Pilot scale
(~2 GB/month CH growth) doesn't need (b)'s incremental support.

### 11.5 Cron wiring

```bash
crontab -e
```

```cron
# Daily PG backup at 03:00 UTC
0 3 * * * /opt/ai-gateway/ops/scripts/backup-pg.sh >> /var/log/ai-gateway-backup.log 2>&1

# Weekly CH backup at 04:00 UTC Sunday
0 4 * * 0 /opt/ai-gateway/ops/scripts/backup-ch.sh >> /var/log/ai-gateway-backup.log 2>&1
```

### 11.6 Monthly restore drill

A backup that hasn't been restored is wishful thinking — run both
drills below on the 1st of every month and log the result in the
operator runbook.

**Postgres restore drill:**

```bash
# Pull yesterday's backup back down.
rclone copy "b2:ai-gateway-backups/postgres/pg-YYYYMMDDTHHMMSSZ.sql.gz" /tmp/

# Restore into a scratch container.
docker run -d --name scratch-pg -e POSTGRES_PASSWORD=scratch postgres:16-alpine

# Poll until pg accepts connections — first boot ~3-8s, fixed
# `sleep 5` was tight under load (mirrors C4.1 H-1 fix for CH).
for i in $(seq 1 30); do
  docker exec scratch-pg pg_isready -U postgres >/dev/null 2>&1 && break
  sleep 1
done

# Restore. `--no-owner` in backup-pg.sh means no ALTER OWNER lines,
# so the drill no longer emits `ERROR: role "gateway" does not
# exist` (C4.1 review pass 9 C-2). Restores into the `postgres`
# default DB; tables land in `public` schema there.
gunzip -c /tmp/pg-*.sql.gz | docker exec -i scratch-pg psql -U postgres

# Sanity query — `projects` is the smallest required table, so a
# non-zero count means the dump roundtripped a real dataset.
docker exec scratch-pg psql -U postgres -c "SELECT count(*) FROM projects;"

# Cleanup.
docker rm -f scratch-pg
rm /tmp/pg-*.sql.gz
```

**ClickHouse restore drill** (Stage 12 C4 adds this — Option-(a)
`BACKUP TO S3` is symmetric with `RESTORE FROM S3`, no local
artifact to copy):

```bash
# Read B2 credentials from .env. NOT `source` (per C1.1 B-2).
B2_ENDPOINT=$(grep -E '^B2_ENDPOINT=' /opt/ai-gateway/.env | tail -n1 | cut -d= -f2-)
B2_BACKUP_BUCKET=$(grep -E '^B2_BACKUP_BUCKET=' /opt/ai-gateway/.env | tail -n1 | cut -d= -f2-)
B2_ACCESS_KEY_ID=$(grep -E '^B2_ACCESS_KEY_ID=' /opt/ai-gateway/.env | tail -n1 | cut -d= -f2-)
B2_APPLICATION_KEY=$(grep -E '^B2_APPLICATION_KEY=' /opt/ai-gateway/.env | tail -n1 | cut -d= -f2-)
BACKUP_FILE=ch-YYYYMMDDTHHMMSSZ.zip   # ← pick a known good

# Spin up a scratch ClickHouse.
docker run -d --name scratch-ch clickhouse/clickhouse-server:24-alpine

# Poll until CH accepts queries — first boot is 8-15s on commodity
# hardware; fixed `sleep 10` was too tight per C4.1 review pass 9 H-1.
# 30 attempts × 1s = 30s budget covers worst-case cold start.
for i in $(seq 1 30); do
  docker exec scratch-ch clickhouse-client --query 'SELECT 1' >/dev/null 2>&1 && break
  sleep 1
done

# Restore from S3 — symmetric with the BACKUP TO S3 in backup-ch.sh.
docker exec -i scratch-ch clickhouse-client <<SQL
RESTORE DATABASE gateway
FROM S3('${B2_ENDPOINT}/${B2_BACKUP_BUCKET}/clickhouse/${BACKUP_FILE}',
        '${B2_ACCESS_KEY_ID}', '${B2_APPLICATION_KEY}')
SQL

# Sanity query — request_events is the largest table; count > 0
# means the BACKUP roundtripped a real dataset.
docker exec scratch-ch clickhouse-client --query \
  "SELECT count(*) FROM gateway.request_events"

# Cleanup.
docker rm -f scratch-ch
```

### 11.7 Alternate backup targets

Pick a different target if B2 doesn't fit (e.g. compliance,
preferred vendor, existing infra). The rclone setup is identical
shape with a different remote type:

- **Cloudflare R2** — $0.015/GB storage, **zero egress**. Better if
  restore-drills happen frequently. `rclone config`: storage type
  `s3`, provider `Cloudflare`, endpoint
  `https://<account-id>.r2.cloudflarestorage.com`.
- **Hetzner Storage Box** — €3/mo per 1 TB (cheapest if using
  Hetzner already). **Note:** same-region risk — both VPS and
  backup are in Hetzner datacenter, regional outage takes both
  down. Use only if combined with a second off-Hetzner copy.
- **AWS S3 / Wasabi / DigitalOcean Spaces** — all S3-API
  compatible. Use the same rclone shape, swap provider + endpoint.

Whichever target is picked, the in-script reference is the rclone
remote name (`b2:`, `r2:`, etc.) — changing target means updating
the remote setup in §11.2 and the `rclone copy` line in §11.3 +
§11.4. Nothing else.

---

## 12. Sentry wiring

DSN already in `.env` (§7). Sentry transport is conditional on `SENTRY_DSN`
being non-empty — see `packages/core/src/observability/sentry.ts`. Once the
gateway and worker boot with the DSN set, you'll see events appear in the
Sentry project on first error.

**One project, two services, two environments:**

- `service` tag — set by C2 init code (gateway vs worker).
- `environment` tag — `SENTRY_ENVIRONMENT` env var. Set to `production`
  here; staging uses `staging`.
- Sentry org-side: create per-environment alert rules, NOT per-environment
  projects. The single-project decision keeps DSN management trivial.

**`sendDefaultPii` is FORCED OFF** in our init code. Do NOT override in
`.env`. The Sentry wizard's onboarding snippet sets `sendDefaultPii: true`
— ignore it. Our `beforeSend` strips Authorization / Cookie / api-key
headers + verifies request-body absence.

---

## 13. PagerDuty wiring (placeholder until pilot)

`ops/alertmanager/routes.yaml` uses three env-var placeholders that
Alertmanager expands at startup (`--config.expand-env=true`):

  - `ALERTMANAGER_PAGERDUTY_KEY` — PagerDuty Events API V2
    integration key.
  - `ALERTMANAGER_SLACK_OPS_URL` — full webhook URL for
    `#ai-gateway-ops` Slack channel.
  - `ALERTMANAGER_SLACK_DEV_URL` — full webhook URL for
    `#ai-gateway-dev-alerts`.

Until they're set, Alertmanager loads the config without error but
delivery attempts fail loudly on first firing — by design (same
fail-loud posture as the original Stage 11 STAGE12_TODO_* string
placeholders, but with a working substitution mechanism that
survives `deploy.sh git reset --hard`).

When PagerDuty + Slack are ready:

1. PagerDuty → Service → Create new "AI Gateway prod".
2. Add Events API V2 integration → copy integration key.
3. Slack → App settings → Incoming Webhooks → create one webhook
   per channel (`#ai-gateway-ops`, `#ai-gateway-dev-alerts`). Each
   gives a full URL like
   `https://hooks.slack.com/services/T00/B00/abc...`.
4. Edit `/opt/ai-gateway/.env`:

```bash
ALERTMANAGER_PAGERDUTY_KEY=<pagerduty-integration-key>
ALERTMANAGER_SLACK_OPS_URL=https://hooks.slack.com/services/<real-url>
ALERTMANAGER_SLACK_DEV_URL=https://hooks.slack.com/services/<real-url>
```

5. Reload Alertmanager so it re-reads the env-substituted config:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --profile observability up -d --force-recreate alertmanager
```

(`restart` alone does NOT re-read env vars on an already-running
container — must recreate. Same gotcha applies to ANY secret
rotation in `.env`; see §17 below.)

6. Fire a synthetic alert to verify (uses the same path C15 e2e tests):

```bash
curl -X POST http://localhost:9093/api/v2/alerts \
  -H 'Content-Type: application/json' \
  -d '[{"labels":{"alertname":"pagerduty_smoke","severity":"page","service":"gateway","environment":"production"},"annotations":{"summary":"PagerDuty wiring smoke"},"startsAt":"'$(date -u +%FT%TZ)'"}]'
```

Expect a real page within 30s. Resolve via PagerDuty UI.

The `routes.yaml` config in git stays unchanged across all this —
only `.env` on the host changes. That's the whole point of the
env-substitution approach.

---

## 14. Deploy mechanics — simple recreate (pilot)

Stage 12 ships **simple recreate**. CI/CD runs:

```bash
cd /opt/ai-gateway
git fetch origin main && git reset --hard origin/main
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --profile observability pull
# Migrations first — must succeed before app containers restart.
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  run --rm gateway pnpm migrate:all
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --profile observability up -d
```

**This produces 5-10 seconds of 5xx during the gateway container
recreate.** Pilot tolerates it for the same reasons documented in
TODO #45: traffic is dominated by mobile submit/poll which retries
transparently, and worker singleton constraint already implies
short scheduler-tick gaps during deploy.

**Cost-of-fix accepted as deferred.** The gateway service stays at
`replicas: 1` for the entire Stage 12 ship — single recreate is
the deploy model. TODO #45 (rolling deploy) is the path that
introduces a second replica AND the script changes needed to
drain replicas one at a time. Until then, do not try to scale
manually via `--scale gateway=N` (Caddyfile is wired for one
upstream + dev compose's `container_name` would collide).

**Trigger to migrate** (see TODO #45 for full criteria): RPS > 5
sustained, customer-visible 502 spikes correlated with deploys, OR
Stage 13 graduates to multi-customer SLA.

Operator script lives at `/opt/ai-gateway/ops/scripts/deploy.sh`
(canonical version in git; this section is the high-level outline).

**Why a high-level outline rather than the verbatim script body?**
The previous revision of this section duplicated the script
verbatim, and every C1.1 fix (M-1 whitespace trim, M-2 diagnostic
curl, B-2 source→grep extraction, H-4 retry loop) drifted the doc
out of sync within hours. Read the file in git when in doubt.

**Pipeline (8 steps):**

1. **Pre-condition**: `[[ -f .env ]]` — exits 1 with actionable
   error if `.env` doesn't exist on the host.
2. **Extract `PROD_API_URL` from `.env`**: grep + cut + sed
   pipeline. NOT `source .env` — source would mangle bcrypt
   hashes in `.env` via shell expansion (`$2a$14$...` → garbage).
   Whitespace trimmed; surrounding quotes stripped; last-
   occurrence wins (dotenv precedence). CI path already has
   `PROD_API_URL` in ssh-env — extraction is a no-op fallback.
3. **Env-guard**: `: "${PROD_API_URL:?must be set...}"`. Fires
   on unset OR empty (`:?` colon-form).
4. **`chmod 600 .env`**: re-assert perms; defensive against
   `cp .env.example .env` reverting them.
5. **`git fetch && git reset --hard origin/main`**: sync repo
   on host with deployed image's source config (Caddyfile,
   compose, rules). NOTE: this rewrites `deploy.sh` itself —
   TODO #48 documents the bash script-rewrite footgun + the
   `exec "$0" "$@"` fix pattern (deferred until a deploy
   actually modifies the script).
6. **`docker compose pull`**: fetch the new image.
7. **`docker compose run --rm gateway pnpm migrate:all`**:
   migrations run BEFORE app restart, so a failed migration
   never starts the new code. Prod overlay's `null` env
   overrides (§10) make this pick up operator's `.env` values
   rather than dev URLs.
8. **`docker compose ... up -d`**: simple recreate (5-10s
   downtime window per decision H).
9. **Post-deploy health check**: retry loop, 30 attempts ×
   2s sleep, `curl --max-time 5` per attempt. Best-case ~60s
   (every curl fast-fails), worst-case ~210s (every curl hits
   the timeout). Tolerates first-deploy Let's Encrypt cert
   issuance (5-30s). On final failure, runs ONE diagnostic
   `curl -v` so the operator sees the exact mode (DNS / TLS /
   503 / connection-refused) rather than a generic "FAILED".

CI / regression coverage:
  - `pnpm test:compose-prod` — asserts the prod overlay strips
    every infra port except Caddy 80+443 (catches the `ports: []`
    vs `!reset []` bug class).
  - `caddy validate` with dummy env (run via `pnpm` script in C2)
    catches Caddyfile drift before deploy.
  - `bash -n ops/scripts/*.sh` syntax check.

---

## 15. CI/CD trigger — PR checks + push-to-main auto-deploy

Stage 12 ships **trunk-based CI/CD**:

- **PR workflow** (`.github/workflows/ci.yml`): on PR open / sync, run
  `pnpm install --frozen-lockfile` → `pnpm lint && pnpm tsc --noEmit && pnpm test`
  against an ephemeral Postgres + Redis + ClickHouse via the same
  `docker-compose.yml` as local dev. Required check on `main`. PR
  can't merge unless the suite passes.
- **Deploy workflow** (`.github/workflows/deploy.yml`): on push to
  `main`, `docker buildx build --platform linux/amd64,linux/arm64
  --push` the image to `ghcr.io/<org>/ai-gateway` tagged with both
  `main` and the commit SHA, then ssh to the prod host (exporting
  `PROD_API_URL` through the ssh env) and run
  `/opt/ai-gateway/ops/scripts/deploy.sh` (§14 above). Multi-arch
  keeps the build honest if the operator's VPS is ARM (Hetzner
  CAX, Oracle Ampere, etc. — decision A in §13 architecture).
- **Secrets needed in GitHub Actions** (Settings → Secrets and variables → Actions):
  - `PROD_HOST` — VPS public IP or hostname (NO `user@` prefix).
    The deploy workflow's `appleboy/ssh-action` step passes
    `host: ${{ secrets.PROD_HOST }}` and `username: deploy`
    separately, so the secret value is the host alone.
  - `PROD_SSH_KEY` — private key of the deploy account
    (`~/.ssh/id_ed25519` of a CI-only user; not the operator's key).
  - `GHCR_TOKEN` — GitHub PAT with `write:packages` for image push.
  - `PROD_API_URL` — full public health-check URL (e.g.
    `https://api.example.com`). Passed through ssh env so
    `deploy.sh`'s post-deploy smoke can run.
- **Rollback** until §14 graduates to rolling-restart: revert the
  bad commit on `main`. The next push-to-main triggers a deploy of
  the reverted version. Window is ~3-5 minutes from "I noticed it"
  to "old version live again" — acceptable for pilot.

**Why not tag-gated?** Pilot is single-operator + single-customer.
Manual tag → deploy adds latency without adding safety (the
operator IS the gatekeeper either way). Revisit when team grows.

**Why not manual-only?** Forgetting to deploy after merging a fix is
the failure mode auto-deploy specifically prevents. The deploy script
itself is the same script either way — auto vs manual only differs
in who triggers it.

**Alternative — operator-push deploy (no GitHub/ghcr):** if you'd
rather push your local tree straight to the host and build the image
THERE instead of routing source + image through GitHub + ghcr, that's
a deferred opt-in, not wired today. Design in `TODO.md #49`: a bare
repo on the host (`/opt/ai-gateway.git`) with a `post-receive` hook
running a `deploy-local.sh` that builds on the box (`compose build`
instead of `compose pull`) and skips the `git reset origin/main`. The
push-to-main CI path above stays the default.

---

## 16. First-deploy smoke checklist

After §1-§13 complete on a fresh server, run through this list in order.
If any step fails, STOP and investigate — do NOT proceed.

- [ ] `dig +short api.<domain>` returns server IPv4.
- [ ] `curl -I https://api.<domain>/health` returns `200 OK` over TLS.
      Cert issued by Let's Encrypt (verify in `curl -v` output).
- [ ] `docker compose ps` — all services `Up` and `healthy`.
- [ ] `docker compose logs gateway worker | grep -i error` — no startup
      errors after the initial connection warm-up.
- [ ] Sentry project shows the boot event (`Gateway started` log line at
      info level — won't trigger alert but confirms transport works).
      Trigger a deliberate error to verify capture: `curl https://api.<domain>/v1/queue/submit -X POST -H 'Content-Type: application/json' -d '{"broken": true}'` should error and appear in Sentry within 60s.
- [ ] Prometheus targets page (`grafana.<domain>` → Datasources →
      Prometheus → Test) shows gateway + worker as `up`.
- [ ] Grafana dashboard loads (`Gateway Overview` shows a green panel
      under "Requests per second" — at least the synthetic curl traffic).
- [ ] Alertmanager UI loads (only reachable via ssh tunnel until §13
      wires the receivers).
- [ ] Backup script: run once by hand, verify R2 has the file.
- [ ] First real project + API key created — follow the full
      onboarding recipe in `docs/operator-runbook.md` →
      "Adding a production project". Two-step (SQL insert into
      `projects` table + `pnpm create-api-key`); operator-runbook
      also covers the secure-share hand-off recipe + project
      shapes (Firebase-backed mobile vs. API-key-only backend).

---

## 17. Secret rotation

Secrets live in `/opt/ai-gateway/.env` per decision E (§13.6). When
a secret needs to change (quarterly rotation, leaked credential,
operator handoff), the procedure is:

1. SSH to the prod host as `deploy`.
2. Edit `.env` with the new value. Keep `chmod 600`.
3. **Force-recreate the containers that read the changed var**
   (NOT just `restart` — a restart re-execs the process inside the
   container but keeps the original env block, so `.env` changes
   don't propagate).

```bash
cd /opt/ai-gateway

# After editing .env: pick the relevant subset of services to recreate.
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  --profile observability up -d --force-recreate <service-names>
```

Quick reference per secret:

  | Secret | Services to recreate |
  |---|---|
  | `FAL_API_KEY` | gateway, worker |
  | `SENTRY_DSN` | gateway, worker |
  | `ALERTMANAGER_*` | alertmanager |
  | `PROMETHEUS_METRICS=1` toggle | gateway, worker |
  | DB password (Postgres) | `ALTER USER` first, then update `POSTGRES_URL`, then recreate gateway + worker |
  | DB password (ClickHouse) | same shape via `ALTER USER … IDENTIFIED WITH`, then recreate gateway + worker |

The `--force-recreate` flag is the load-bearing detail. Without it,
`up -d` is a no-op when the image and config hash haven't changed.

## 18. Day-2 runbook references

- Incident response: see `docs/operator-runbook.md`.
- Observability queries: see `docs/observability-recipes.md`.
- Common fal API quirks: see `docs/fal-api-notes.md`.
- Architectural rationale: see `ARCHITECTURE.md` (§13 deploy, §11
  observability).

---

## Appendix A — port reference

Internal docker network (NOT exposed to public internet):

| Service | Port | Used by |
|---|---|---|
| postgres | 5432 | gateway, worker, scripts |
| redis | 6379 | gateway, worker |
| clickhouse | 8123 (HTTP) | gateway, worker |
| gateway | 3000 | caddy, prometheus |
| worker | 9100 (metrics only) | prometheus |
| prometheus | 9090 | grafana, ssh-tunneled ops |
| alertmanager | 9093 | prometheus, ssh-tunneled ops |
| grafana | 3000 | caddy (with basic auth) |

Public (via Caddy on host port 80/443):

| Host | Backend | Auth |
|---|---|---|
| `api.<domain>` | `gateway:3000` (single replica until TODO #45) | per-request JWT or API key |
| `grafana.<domain>` | grafana | Caddy basic auth |

Prometheus / Alertmanager / DB ports are **never** exposed publicly. For
operator access:

```bash
ssh -L 9090:localhost:9090 -L 9093:localhost:9093 deploy@<server-ip>
# then browse to localhost:9090 / localhost:9093 in the operator browser.
```

---

## Appendix B — placeholders to fill before deploy

Search and replace the following before this doc goes to a real operator:

- `<TBD>.tld` → real domain (§14 open question)
- `<server-ip>` / `<server-ipv4>` / `<server-ipv6>` → VPS public IPs
- `<org>` → GitHub org owning the repo
- `<keyID>` / `<applicationKey>` → from §11.1 (Backblaze B2 app key)
- `<account-id>` → Cloudflare R2 account id (only if using R2
  alternate per §11.7)
- `<PROD_DB_PASSWORD>` / `<PROD_CH_PASSWORD>` → fresh `openssl rand`
- `<real-key>` / `<real-url>` (PagerDuty + Slack webhooks) → from §13

A `grep -RnE '<[A-Z_-]+>' docs/server-setup.md` from a fresh checkout
lists every remaining placeholder.
