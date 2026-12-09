# CRM backend on a fresh Ubuntu VPS

This setup runs the API on an Ubuntu 24.04 LTS VPS behind Caddy. The frontend stays in its separate Netlify project. The API uses an existing MongoDB replica set. Finance approval and ledger transactions require a replica set or sharded deployment. A fresh VPS can connect to the existing CRM database without moving it.

## 1. Set up the VPS and DNS

Use a non-root SSH account with `sudo`. At the VPS provider firewall, allow SSH from your administrative IPs and allow inbound TCP 80 and 443 for Caddy. Point the DNS `A` record for your API hostname at the VPS IPv4 address. Add an `AAAA` record only if IPv6 reaches the VPS. Keep MongoDB and the API's internal port private.

Install Docker Engine and the Compose plugin using Docker's [Ubuntu installation guide](https://docs.docker.com/engine/install/ubuntu/). On a fresh Ubuntu host, the Docker repository setup looks like this:

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
. /etc/os-release
printf 'Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: %s\nComponents: stable\nArchitectures: %s\nSigned-By: /etc/apt/keyrings/docker.asc\n' \
  "${UBUNTU_CODENAME:-$VERSION_CODENAME}" "$(dpkg --print-architecture)" \
  | sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo docker compose version
```

## 2. Clone and configure

```sh
sudo install -d -o "$(id -un)" -g "$(id -gn)" /opt/crm-backend
git clone --branch release/finance-vps https://github.com/zahid-jamali/backend-techsynergy-crm.git /opt/crm-backend
cd /opt/crm-backend
umask 077
cp .env.example .env
chmod 600 .env
${EDITOR:-nano} .env
```

Use a read-only GitHub deploy key to clone a private repository. In that case replace the HTTPS clone URL with `git@github.com:zahid-jamali/backend-techsynergy-crm.git`. If the release has since been merged, clone the agreed branch and check out the reviewed commit.

Set these values in `.env`:

| Variable | Value |
| --- | --- |
| `API_DOMAIN` | API hostname only, such as `api.example.com` |
| `API_CORS_ORIGINS` | Exact Netlify or custom frontend origin, such as `https://your-site.netlify.app`. Separate multiple origins with commas. Use no trailing slash. |
| `MONGODB_URI` | Authorized application URI including the intended database name. If using Atlas, allowlist the VPS's stable egress IP and use a database user scoped to this database. |
| `JWT_SECRET` | A strong server secret. Keep the current value during a move if existing sessions must stay valid. For a new installation use `openssl rand -hex 32`. |
| `CLOUDINARY_CLOUD`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Cloudinary credentials for PO files, delivery attachments and other uploads. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Existing Cloudflare Turnstile widget keys. Authorize the actual Netlify/custom frontend hostname in the widget. |
| `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `GMAIL_FROM` | Optional if the company uses Gmail notifications. Clear the example values if mail is unused. |

URL-encode special characters within the MongoDB username and password. Preserve the existing users and business data by connecting to the approved existing database or restoring the approved backup before launch. An empty database does not have an administrator account. Use a backup containing the intended users or have the database administrator seed the initial admin through the organization's onboarding process before opening access.

Keep `.env` outside Git. For a staging rehearsal, use a separate database and `CRM_NODE_ENV=staging`, `FBR_ENABLED=true`, `FBR_ENV=sandbox`, and the sandbox token. The Compose default is `NODE_ENV=production`; production invoice issuance requires `FBR_ENV=production`, `FBR_ENABLED=true`, the credential issued for that environment and the correct `FBR_SELLER_*` fields. Confirm the new VPS's outbound IP with the licensed integrator if the integration uses IP whitelisting. Keep the Finance go-live gate from the release handoff in force until the integrator's linked-note flow is verified.

## 3. Build, start and verify

```sh
cd /opt/crm-backend
sudo docker compose config --quiet
sudo docker compose up -d --build --wait
sudo docker compose ps
sudo docker compose logs --tail=80 backend caddy
curl -fsS https://api.example.com/health
curl -fsS https://api.example.com/ready
curl -fsS -D - -o /dev/null -H 'Origin: https://your-site.netlify.app' \
  https://api.example.com/api/user/captcha
```

`/health` checks the process. `/ready` returns `{"ready":true}` once MongoDB is connected. Check that the browser origin appears in `Access-Control-Allow-Origin`. Caddy obtains and renews HTTPS certificates, keeping its data in named Docker volumes. Run `sudo docker compose logs -f backend caddy` during diagnosis. An unhealthy backend usually points to MongoDB credentials or network access. TLS errors usually point to DNS or inbound TCP 80/443.

For a prebuilt image, the backend repository's **Verify backend Docker image** workflow exports a Linux amd64 image after a successful test. The default VPS instructions build the exact checked-out source locally and also work on a supported ARM64 VPS.

On an amd64 VPS, download and unzip the `crm-backend-amd64` artifact from the successful run for your checked-out commit. To use it instead of building locally, run these commands from the backend checkout:

```sh
sudo docker load -i /path/to/crm-backend-amd64.tar.gz
sudo docker tag "crm-backend:$(git rev-parse HEAD)" techsynergy-crm-backend:local
sudo docker compose up -d --no-build --wait
```

## 4. Point Netlify to the new backend

1. Open the frontend project in Netlify. In **Project configuration → Environment variables**, set the production value of `REACT_APP_BACKEND_URL` to `https://api.example.com/api/`. Keep the trailing `/` because the frontend appends route names.
2. Deploy the reviewed frontend commit through the project's configured production branch. Netlify builds use Node.js 22 from `netlify.toml`. Preview deploys should use staging values scoped to their own Netlify context.
3. Confirm the browser uses the new API URL. Test login, CAPTCHA, one authorized upload, and an authorized Finance read. Verify FBR notes in the approved environment before opening Finance issuance to the company.
4. Keep the previous API available during cutover. Use one active production issuer so two deployments cannot independently send invoices during the switch.

## 5. Updates, backups and rollback

Record the previous backend commit, frontend deploy and database backup before a release. Pull the reviewed update and rebuild the container:

```sh
cd /opt/crm-backend
git rev-parse HEAD
git pull --ff-only
sudo docker compose up -d --build --wait
curl -fsS https://api.example.com/ready
```

To roll back the backend application, check out the recorded compatible commit and run the same Compose build and readiness checks. If the frontend changed with the backend, roll back to the matching Netlify deploy or restore its previous API URL and redeploy. Treat MongoDB backup/restore as a separate operation. Code rollback does not reverse data writes or FBR submissions. Keep verified database backups, `.env` backups in a secret store, and the Caddy volumes.

References: [Caddy HTTPS](https://caddyserver.com/docs/automatic-https), [Netlify environment variables](https://docs.netlify.com/build/environment-variables/get-started/), [Atlas network access](https://www.mongodb.com/docs/atlas/security/ip-access-list/), [Turnstile hostnames](https://developers.cloudflare.com/turnstile/additional-configuration/hostname-management/).
