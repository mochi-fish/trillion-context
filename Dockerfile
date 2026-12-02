# trillion-context proxy in a container (inherited from billion-context #3389).
#
# Installs the published npm package at build time (the tested artifact — no
# source is compiled in the image) and runs the proxy as a long-lived service.
#
#   docker build -t trillion-context .
#   docker run -d --name trillion -p 8787:8787 \
#     -v trillion-config:/root/.config/trillion-context \
#     -v trillion-data:/root/.local/share/trillion-context \
#     -v trillion-cache:/root/.cache/trillion-context \
#     -v trillion-state:/root/.local/state/trillion-context \
#     trillion-context
#
# Volumes from an image of upstream billion-context hold billion-context
# directories; mount them at the billion-context paths instead and the proxy
# keeps using them in place (README: "Relationship to upstream").
#
# Updates: rebuild/pull a newer image. In-container self-update is OFF by
# default (ACP_AUTO_UPDATE=0) so the running copy can never silently drift
# from its image version; opt back in with `-e ACP_AUTO_UPDATE=1`. Pin a
# release with `--build-arg TRILLION_VERSION=<version>` (default: latest).

FROM node:24-slim

ARG TRILLION_VERSION=latest
RUN npm install -g --no-audit --no-fund "@mochi-fish/trillion-context@${TRILLION_VERSION}"

ENV ACP_AUTO_UPDATE=0

EXPOSE 8787

VOLUME ["/root/.config/trillion-context", "/root/.local/share/trillion-context", "/root/.cache/trillion-context", "/root/.local/state/trillion-context"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/__trillion/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["trillion", "--host", "0.0.0.0", "--port", "8787"]
