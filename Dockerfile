# FROM node:22-bookworm-slim AS build
# WORKDIR /app
# COPY package.json package-lock.json ./
# RUN npm ci --include=dev
# COPY vite.config.js ./
# COPY client ./client
# COPY shared ./shared
# RUN VITE_API_URL= npm run build

# FROM node:22-bookworm-slim AS runtime
# WORKDIR /app
# ENV NODE_ENV=production
# ENV PORT=3001
# ENV DEMO_MODE=false
# ENV DEPLOYMENT_PROVIDER=aws
# COPY package.json package-lock.json ./
# RUN npm ci --omit=dev && npm cache clean --force
# COPY --from=build /app/dist ./dist
# COPY server ./server
# COPY shared ./shared
# RUN mkdir -p /app/.data && chown node:node /app/.data
# USER node
# EXPOSE 3001
# CMD ["node", "server/index.js"]

# syntax=docker/dockerfile:1
# Build for the same CPU architecture selected in the ECS task definition.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY vite.config.js ./
COPY client ./client
COPY shared ./shared
# Frontend and API are served by the same Express process and origin.
ENV VITE_API_URL=""
RUN npm run build

FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=3001 DEMO_MODE=false
COPY --chown=node:node package.json package-lock.json ./
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node server ./server
COPY --chown=node:node shared ./shared
COPY --chown=node:node resources/ledgers/v2 ./resources/ledgers/v2
RUN mkdir -p /app/.data && chown node:node /app/.data
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.js"]
