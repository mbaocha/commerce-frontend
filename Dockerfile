ARG CORE_IMAGE=dialogcart-core:phase3
ARG POSTGRES_IMAGE=dialogcart-postgres:phase3
FROM node:22-bookworm-slim AS node
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 HUSKY=0
COPY package*.json ./
RUN npm ci --legacy-peer-deps --no-audit --no-fund
FROM node AS build
COPY . .
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_CLERK_SIGN_IN_URL
ARG NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_STRIPE_PRICES=none
RUN case "$NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY" in pk_live_*) mode=live ;; pk_test_*) mode=test ;; *) exit 1 ;; esac && \
    CLERK_SECRET_KEY=sk_test_build STRIPE_MODE=$mode STRIPE_SECRET_KEY=sk_${mode}_build STRIPE_WEBHOOK_SECRET=whsec_build BILLING_PLAN_ENV=prod npm run build

RUN mv .next/cache /next-build-cache

FROM node AS driver
RUN mkdir /driver && cp -r node_modules/pg* node_modules/postgres-* node_modules/split2 node_modules/xtend /driver/

FROM ${POSTGRES_IMAGE} AS migrate
WORKDIR /app
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=driver /driver ./node_modules
COPY --chmod=755 scripts/commerce-migrate.mjs scripts/
COPY migrations/release/ migrations/release/
USER postgres
ENTRYPOINT ["node","scripts/commerce-migrate.mjs","migrate"]

FROM ${CORE_IMAGE} AS commerce
USER root
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# The WhatsApp worker decodes voice notes with opusdec (ADR-012 6F-1). Pinned: change on purpose only.
RUN apt-get update && apt-get install -y --no-install-recommends opus-tools=0.2-1+b1 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY scripts/requirements-storage.txt .
RUN pip install --no-cache-dir -r requirements-storage.txt && mkdir uploads && chown 10001:10001 uploads
COPY --from=build /app /app
RUN chmod -R a+rX,go-w scripts src messages public migrations && mkdir .next/cache && chown 10001:10001 .next/cache
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
USER 10001:10001
EXPOSE 3000
CMD ["node","scripts/serve-https.mjs"]
