FROM node:26-alpine
RUN apk --no-cache upgrade

ARG VERSION=dev
ARG COMMIT=unknown
ARG BUILD_TIME=unknown

ENV BUILDME_MCP_VERSION=$VERSION
ENV BUILDME_MCP_GIT_COMMIT=$COMMIT
ENV BUILDME_MCP_BUILD_TIME=$BUILD_TIME

WORKDIR /app
COPY package.json package-lock.json ./
# The server does not need npm, and its own packages have open vulnerabilities.
RUN npm ci --omit=dev && rm -rf /usr/local/lib/node_modules/npm /root/.npm
COPY dist/ dist/

EXPOSE 3001
CMD ["node", "dist/index.js"]
