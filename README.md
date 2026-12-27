# Ngandu University Telemedicine Hospital

Static multilingual website with an optional Node.js appointment-request API.

## Languages

The English page is at `/`. Localized entry pages are in `/fr/`, `/sw/`, `/es/`, `/ar/`, `/ln/`, and `/lua/`. The Arabic page uses right-to-left layout. Lingala and Tshiluba translations are drafts and must be reviewed by fluent local health-language reviewers before launch.

## Run locally

Requires Node.js 22.13 or newer. Generate fresh secrets in PowerShell and start the server:

```powershell
$env:APPOINTMENT_DATA_KEY = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:APPOINTMENT_ADMIN_TOKEN = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
$env:APPOINTMENT_REQUESTS_ENABLED = "true"
npm start
```

The site is served at `http://127.0.0.1:3000`. Request intake is disabled unless `APPOINTMENT_REQUESTS_ENABLED` is exactly `true`. The database defaults to `data/appointment-requests.sqlite`; set `APPOINTMENTS_DB_PATH` to change it. The encryption key and admin token are required and must never be committed. Keep the encryption key backed up securely; encrypted requests cannot be read if it is lost.

The request form collects a name, contact method, region, and preferred consultation type only. It does not ask for symptoms or medical records. Requests are stored encrypted at rest, marked `pending_review`, and automatically removed after 30 days; apply the same retention limit to backups. A request is not an appointment confirmation. Staff can list requests with a bearer token:

```powershell
curl.exe -H "Authorization: Bearer $env:APPOINTMENT_ADMIN_TOKEN" http://127.0.0.1:3000/api/admin/appointment-requests
```

Delete a processed request with `DELETE /api/admin/appointment-requests/{id}` and the same bearer token. The public health endpoint, `GET /api/status`, reports whether request intake is enabled.

## Checks

```powershell
npm test
```

GitHub Pages cannot run this API. Deploy the Node server separately behind HTTPS, configure secure backups and access controls, and complete local privacy, legal, clinical, and translation reviews before enabling real requests. The API is a request-intake foundation; it does not check clinician coverage, schedule a visit, send notifications, or provide medical care.

## Deploy with Docker and HTTPS

The `deployment/` folder contains a Docker Compose setup for the Node API behind Caddy. Caddy obtains and renews HTTPS certificates automatically. This does not create a public deployment by itself: you need a VPS with Docker Compose installed, a domain whose DNS points to that VPS, and inbound ports 80 and 443 open.

From the repository root, create a `.env` file with a real domain and fresh secrets:

```powershell
$domain = Read-Host "Public hostname (for example, care.example.org)"
$key = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$token = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
$config = (Get-Content .env.example -Raw).Replace("telemedicine.example.org", $domain).Replace("replace-with-64-hex-characters", $key).Replace("replace-with-at-least-32-random-bytes", $token)
Set-Content -Path .env -Value $config -Encoding ascii
Remove-Variable key, token
```

Keep `.env` private and backed up securely; never commit it. Start the services from the repository root:

```powershell
docker compose --env-file .env -f deployment/compose.yaml up -d --build
```

The site and API are available at `https://<your-domain>`. Intake remains disabled by default. After local privacy, legal, clinical, and operational approval, change `APPOINTMENT_REQUESTS_ENABLED=false` to `true` in `.env` and recreate the API:

```powershell
docker compose --env-file .env -f deployment/compose.yaml up -d --force-recreate api
```

The API is not exposed directly to the internet; Caddy proxies requests over the private Compose network and supplies the client address used by rate limiting. Persistent Docker volumes hold the encrypted request database and Caddy's TLS state. Back up the database and encryption key securely, and apply the 30-day retention limit to backups too.
