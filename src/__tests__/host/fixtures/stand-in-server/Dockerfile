# A stand-in for a game server (see server.mjs), with a client for hostname
# routing (see client.mjs). Build it where the test runs:
#
#   docker build -t nodes-test-mc:stable src/__tests__/host/fixtures/stand-in-server
#
# The client runs from the same image: docker run --entrypoint node ... /client.mjs
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}
COPY server.mjs /server.mjs
COPY client.mjs /client.mjs
ENTRYPOINT ["node", "/server.mjs"]
