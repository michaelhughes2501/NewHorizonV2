# syntax=docker/dockerfile:1
# New Horizon V2: Express 5 API + Vite client in one Node process on port 3000.
# The server runs through tsx (a devDependency), so the image keeps dev deps.
# Behind antivirus or a TLS-intercepting proxy: docker build --secret id=ca,src=/path/to/ca.crt .
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=ca,required=false \
    NODE_EXTRA_CA_CERTS=$([ -f /run/secrets/ca ] && echo /run/secrets/ca) npm ci --no-audit --no-fund
COPY . .
RUN npm run build && chown -R node:node /app
ENV NODE_ENV=production PORT=3000
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["npx", "tsx", "server.ts"]
