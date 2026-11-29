FROM moby/buildkit:v0.34.2-rootless@sha256:c8252268760e1baba80780d63d738ef9f260fb7c7c0973c78494cb9ddd99eda1
USER root
RUN apk add --no-cache nodejs git tar \
  && mkdir -p /work /app \
  && chown 1000:1000 /work
COPY dist/service.mjs /app/service.mjs
USER 1000:1000
ENV PORT=8080 WORK_DIR=/work
EXPOSE 8080
ENTRYPOINT ["node", "/app/service.mjs"]
