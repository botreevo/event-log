FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY artifacts ./artifacts
COPY merkle ./merkle
COPY internal ./internal
COPY cmd ./cmd
RUN CGO_ENABLED=0 go build -trimpath -o /eventlogd ./cmd/eventlogd
RUN mkdir /data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /eventlogd /eventlogd
# An empty volume mounted here takes this directory's owner, so the nonroot user can write to it.
COPY --from=build --chown=65532:65532 /data /data
# The database and the relay key live here.
VOLUME /data
ENV EVENTLOG_DATA=/data
EXPOSE 8080
ENTRYPOINT ["/eventlogd"]
