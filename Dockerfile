FROM node:22-alpine

WORKDIR /app
COPY package.json server.mjs openai-bridge.mjs ./

ENV NODE_ENV=production \
    GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=8787

EXPOSE 8787
USER node
CMD ["node", "server.mjs"]
