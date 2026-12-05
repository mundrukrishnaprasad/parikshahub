# Cloudflare review proxy

The public review build is reachable at:

<https://parikshahub.kp489292.workers.dev>

The Worker is a reverse proxy. The platform itself runs as the Docker Compose
stack described in the root README, because Cloudflare Workers cannot host
PostgreSQL, RabbitMQ, Redis or the seven Node.js processes.

## How it works

1. `cloudflared tunnel --url http://127.0.0.1:8080` exposes the local web
   container over HTTPS.
2. The Worker forwards every request to the tunnel origin in `ORIGIN`, preserving
   the method, body, authorization header and binary responses such as admit-card
   PDFs.
3. The browser only sees the stable `workers.dev` hostname.

## Deploy

```bash
cd deploy/cloudflare
cp wrangler.toml.example wrangler.toml
# Set ORIGIN to the current tunnel URL.
npx wrangler deploy
```

## Update the origin

Quick tunnels receive a new hostname when `cloudflared` restarts. Update
`ORIGIN` in `wrangler.toml` and run `npx wrangler deploy` again.

## Limitation

The Worker keeps the public hostname stable, but the origin is still the review
machine. The URL is online only while Docker, the WSL keep-alive and
`cloudflared` are running. An always-on deployment needs a VM or container host
with persistent storage; Workers and Pages cannot run this stack on their own.
