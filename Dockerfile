FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY bin/ ./bin/
COPY lib/ ./lib/

RUN addgroup -g 10001 -S bridge \
  && adduser -u 10001 -S bridge -G bridge \
  && mkdir -p /data/handoffs /etc/dsh-a2a-bridge \
  && chown -R 10001:10001 /data/handoffs /etc/dsh-a2a-bridge /app \
  && chmod 0700 /data/handoffs

USER 10001:10001
EXPOSE 41412

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:41412/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "bin/a2a-bridge.mjs", "mesh"]
CMD ["--config", "/etc/dsh-a2a-bridge/peers.json", "--host", "0.0.0.0", "--port", "41412", "--handoff-dir", "/data/handoffs"]
