# stdio MCP server image built from this repo's source (used by Glama's build check)
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY index.js ./
USER node
ENTRYPOINT ["node", "index.js"]
