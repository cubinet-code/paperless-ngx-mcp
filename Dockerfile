# syntax=docker/dockerfile:1

# Pinned by digest (the multi-arch index, so amd64 and arm64 both build);
# Dependabot proposes updates.
FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/build ./build
USER node
# stdio by default (docker run -i). For Streamable HTTP pass: --http --host 0.0.0.0 --port 3000
# and leave PAPERLESS_API_KEY unset: each HTTP client sends its own Paperless token.
ENTRYPOINT ["node", "build/index.js"]
