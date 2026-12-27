FROM node:24.24.0-alpine3.24

# Passed by the Supervisor, which also adds these labels itself when it builds.
ARG BUILD_VERSION
ARG BUILD_ARCH
LABEL io.hass.type="app" \
      io.hass.version="${BUILD_VERSION}" \
      io.hass.arch="${BUILD_ARCH}"

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src ./src

# Root (the image default) on purpose: the Supervisor writes /data/options.json as root, mode 0600.
CMD ["node", "src/main.ts"]
