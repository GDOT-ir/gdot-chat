# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
FROM mcr.microsoft.com/dotnet/sdk:11.0@sha256:d50f6bd1a60bcc7a16eb0ea542e5663a7ddba5308a35f106c53e5c4465873831 AS build
WORKDIR /src

# Restore using project files first for Docker layer caching
COPY GdotChat.Domain/GdotChat.Domain.csproj GdotChat.Domain/
COPY GdotChat.Application/GdotChat.Application.csproj GdotChat.Application/
COPY GdotChat.Infrastructure/GdotChat.Infrastructure.csproj GdotChat.Infrastructure/
COPY GdotChat.Api/GdotChat.Api.csproj GdotChat.Api/
RUN dotnet restore GdotChat.Api/GdotChat.Api.csproj

COPY GdotChat.Domain/ GdotChat.Domain/
COPY GdotChat.Application/ GdotChat.Application/
COPY GdotChat.Infrastructure/ GdotChat.Infrastructure/
COPY GdotChat.Api/ GdotChat.Api/

RUN dotnet publish GdotChat.Api/GdotChat.Api.csproj \
    -c Release \
    -o /app/publish \
    --no-restore \
    /p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:11.0@sha256:7307feb1b08419ff3d001b9f0280fbc090f5ec31f8de3caddac5b460e9e284a9 AS runtime
WORKDIR /app

# Upgrade glibc and install curl for container HEALTHCHECK, then drop root privileges
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade libc6 libc-bin libc-gconv-modules-extra \
    && apt-get install -y --no-install-recommends curl \
    && for pkg in libc6 libc-bin libc-gconv-modules-extra; do \
         dpkg --compare-versions "$(dpkg-query -W "$pkg" | awk '{print $2}')" ge 2.43-2ubuntu2.9 || exit 1; \
       done \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/publish ./

ENV ASPNETCORE_URLS=http://+:8080 \
    ASPNETCORE_ENVIRONMENT=Production \
    DOTNET_EnableDiagnostics=0

EXPOSE 8080
USER $APP_UID

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/health || exit 1

ENTRYPOINT ["dotnet", "GdotChat.Api.dll"]
