# A stand-in for a game server (see server.mjs), with a client for hostname
# routing (see client.mjs). Build it where the test runs:
#
#   docker build -t nodes-test-mc:stable src/__tests__/host/fixtures/stand-in-server
#
# The client runs from the same image: docker run --entrypoint node ... /client.mjs
# The server starts through start.sh (see there: a slow start on request).
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}
COPY server.mjs /server.mjs
COPY client.mjs /client.mjs
COPY start.sh /start.sh
# A checkout on Windows may have given it CRLF line ends, which sh does not take.
RUN tr -d '\r' < /start.sh > /start.lf && mv /start.lf /start.sh && chmod 755 /start.sh
ENTRYPOINT ["/start.sh"]
