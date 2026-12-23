# syntax=docker/dockerfile:1.7
FROM mcr.microsoft.com/dotnet/sdk:11.0 AS build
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

FROM mcr.microsoft.com/dotnet/aspnet:11.0 AS runtime
WORKDIR /app

# Install curl for container HEALTHCHECK, then drop root privileges
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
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
