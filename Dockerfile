FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY artifacts ./artifacts
COPY merkle ./merkle
COPY internal ./internal
COPY cmd ./cmd
RUN CGO_ENABLED=0 go build -trimpath -o /eventlogd ./cmd/eventlogd

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /eventlogd /eventlogd
# The database and the relay key live here: mount a volume owned by uid 65532.
VOLUME /data
ENV EVENTLOG_DATA=/data
EXPOSE 8080
ENTRYPOINT ["/eventlogd"]
