# syntax=docker/dockerfile:1

FROM node:20-alpine AS build

WORKDIR /app

# Install workspace dependencies before copying source to make dependency caching effective.
COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/package.json
COPY packages/anomaly-detection/package.json packages/anomaly-detection/package.json
COPY packages/rate-limiter/package.json packages/rate-limiter/package.json
COPY packages/reputation/package.json packages/reputation/package.json
RUN npm ci

COPY apps/gateway apps/gateway
COPY packages/anomaly-detection packages/anomaly-detection
COPY packages/rate-limiter packages/rate-limiter
COPY packages/reputation packages/reputation
RUN npm run build --workspace=@adaptive-api-gateway/anomaly-detection
RUN npm run build --workspace=@adaptive-api-gateway/rate-limiter
RUN npm run build --workspace=@adaptive-api-gateway/reputation
RUN npm run build --workspace=gateway

FROM node:20-alpine AS production

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY apps/gateway/package.json apps/gateway/package.json
COPY packages/anomaly-detection/package.json packages/anomaly-detection/package.json
COPY packages/rate-limiter/package.json packages/rate-limiter/package.json
COPY packages/reputation/package.json packages/reputation/package.json
RUN npm ci --omit=dev --workspace=gateway && npm cache clean --force

COPY --from=build /app/apps/gateway/dist apps/gateway/dist
COPY apps/gateway/src/migrations apps/gateway/src/migrations
COPY apps/frontend apps/frontend
COPY --from=build /app/packages/anomaly-detection/dist packages/anomaly-detection/dist
COPY --from=build /app/packages/rate-limiter/dist packages/rate-limiter/dist
COPY --from=build /app/packages/reputation/dist packages/reputation/dist

USER node
EXPOSE 3000

CMD ["node", "apps/gateway/dist/index.js"]
