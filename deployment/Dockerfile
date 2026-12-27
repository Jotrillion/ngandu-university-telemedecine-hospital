FROM node:22-alpine

WORKDIR /app

COPY --chown=node:node package.json server.js index.html styles.css script.js ./
COPY --chown=node:node fr ./fr
COPY --chown=node:node sw ./sw
COPY --chown=node:node es ./es
COPY --chown=node:node ar ./ar
COPY --chown=node:node ln ./ln
COPY --chown=node:node lua ./lua

RUN mkdir -p /app/data && chown node:node /app/data

ENV NODE_ENV=production
USER node
EXPOSE 3000

CMD ["node", "server.js"]
