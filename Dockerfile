# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Build stage: install the whole workspace, generate the Prisma client and
# compile every package, service, tool and the web app.
# ---------------------------------------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app

RUN apk add --no-cache openssl

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
COPY services ./services
COPY tools ./tools
COPY apps/web/package.json ./apps/web/package.json

RUN npm ci

COPY apps/web ./apps/web

RUN npx prisma generate --schema packages/db/prisma/schema.prisma
RUN npm run build

# ---------------------------------------------------------------------------
# Runtime stage: one image serves the API gateway, domain services, worker and
# simulators. The compose file selects the command per container.
# ---------------------------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN apk add --no-cache openssl

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/tsconfig.base.json ./tsconfig.base.json
COPY --from=build /app/packages ./packages
COPY --from=build /app/services ./services
COPY --from=build /app/tools ./tools
COPY --from=build /app/apps/web/package.json ./apps/web/package.json
COPY --from=build /app/apps/web/dist ./apps/web/dist

EXPOSE 4000 4101 4102 4103 4104 4200 4300

CMD ["node", "services/api/dist/index.js"]

# ---------------------------------------------------------------------------
# Web stage: static Vite output behind nginx, which also proxies API calls to
# the gateway so the browser only ever talks to one origin.
# ---------------------------------------------------------------------------
FROM nginx:1.27-alpine AS web
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
