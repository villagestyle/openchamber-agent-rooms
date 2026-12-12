FROM node:22-alpine

WORKDIR /app
COPY main.js ./hub/main.js
COPY public ./hub/public

ENV HUB_HOST=0.0.0.0 \
    HUB_PORT=8787 \
    HUB_DATA_DIR=/data

RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 8787

CMD ["node", "hub/main.js"]
