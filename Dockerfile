# syntax=docker/dockerfile:1

# Pinned by digest (the multi-arch index, so amd64 and arm64 both build);
# Dependabot proposes updates.
FROM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/build ./build
USER node
# stdio by default (docker run -i). For Streamable HTTP pass: --http --host 0.0.0.0 --port 3000
# and leave PAPERLESS_API_KEY unset: each HTTP client sends its own Paperless token.
ENTRYPOINT ["node", "build/index.js"]
