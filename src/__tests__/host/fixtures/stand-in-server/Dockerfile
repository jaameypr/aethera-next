# A stand-in for a game server (see server.mjs). Build it where the test runs:
#
#   docker build -t nodes-test-mc:stable src/__tests__/host/fixtures/stand-in-server
#
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}
COPY server.mjs /server.mjs
ENTRYPOINT ["node", "/server.mjs"]
