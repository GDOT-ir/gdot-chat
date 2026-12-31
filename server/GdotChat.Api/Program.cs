using StackExchange.Redis;
using System.Globalization;
using System.Security.Claims;
using System.Text;
using System.Threading.RateLimiting;
using GdotChat.Api.Authorization;
using GdotChat.Api.Middleware;
using GdotChat.Api.Observability;
using GdotChat.Api.Security;
using GdotChat.Domain.Entities;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.HttpOverrides;
using GdotChat.Application.Options;
using GdotChat.Infrastructure;
using GdotChat.Infrastructure.Http;
using GdotChat.Infrastructure.Hubs;
using GdotChat.Infrastructure.Persistence;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;
using Microsoft.OpenApi;

var builder = WebApplication.CreateBuilder(args);

if (builder.Configuration.GetValue<bool>("Logging:JsonConsole") || builder.Environment.IsProduction())
{
    builder.Logging.AddJsonConsole(o =>
    {
        o.IncludeScopes = false;
        o.TimestampFormat = "yyyy-MM-ddTHH:mm:ss.fffZ";
        o.UseUtcTimestamp = true;
    });
}

// SEC-02: the Staging (tunnel) launch profile reuses this machine's user-secrets when it asks to
// (Gdot__LoadUserSecrets=true). ASP.NET only loads user-secrets in Development by default.
if (builder.Environment.IsStaging()
    && bool.TryParse(builder.Configuration["Gdot:LoadUserSecrets"], out var loadUserSecrets)
    && loadUserSecrets)
{
    builder.Configuration.AddUserSecrets(typeof(Program).Assembly, optional: true);
    // Keep env vars and command line above user-secrets (same precedence as Development).
    builder.Configuration.AddEnvironmentVariables();
    builder.Configuration.AddCommandLine(args);
}

builder.Services.Configure<JwtOptions>(builder.Configuration.GetSection(JwtOptions.SectionName));
builder.Services.Configure<RelayOptions>(builder.Configuration.GetSection(RelayOptions.SectionName));
builder.Services.Configure<AttachmentOptions>(builder.Configuration.GetSection(AttachmentOptions.SectionName));
builder.Services.Configure<HistoryBlobOptions>(builder.Configuration.GetSection(HistoryBlobOptions.SectionName));
builder.Services.Configure<ProfilePhotoOptions>(builder.Configuration.GetSection(ProfilePhotoOptions.SectionName));
builder.Services.Configure<MinioOptions>(builder.Configuration.GetSection(MinioOptions.SectionName));
builder.Services.Configure<RateLimitOptions>(builder.Configuration.GetSection(RateLimitOptions.SectionName));
builder.Services.Configure<GroupOptions>(builder.Configuration.GetSection(GroupOptions.SectionName));
builder.Services.Configure<ServerInfoOptions>(builder.Configuration.GetSection(ServerInfoOptions.SectionName));
builder.Services.Configure<TlsOptions>(builder.Configuration.GetSection(TlsOptions.SectionName));
builder.Services.Configure<UpdatesOptions>(builder.Configuration.GetSection(UpdatesOptions.SectionName));
builder.Services.Configure<SecurityHeadersOptions>(builder.Configuration.GetSection(SecurityHeadersOptions.SectionName));
builder.Services.Configure<PushOptions>(builder.Configuration.GetSection(PushOptions.SectionName));
builder.Services.Configure<SealedSenderOptions>(builder.Configuration.GetSection(SealedSenderOptions.SectionName));
builder.Services.AddSingleton<IValidateOptions<KtOptions>, GdotChat.Api.Services.KtOptionsValidator>();
builder.Services.AddOptions<KtOptions>()
    .Bind(builder.Configuration.GetSection(KtOptions.SectionName))
    .ValidateOnStart();
builder.Services.AddSingleton<IValidateOptions<FederationOptions>, GdotChat.Api.Services.FederationOptionsValidator>();
builder.Services.AddOptions<FederationOptions>()
    .Bind(builder.Configuration.GetSection(FederationOptions.SectionName))
    .ValidateOnStart();
builder.Services.Configure<ObservabilityOptions>(builder.Configuration.GetSection(ObservabilityOptions.SectionName));
builder.Services.AddSingleton<GdotMetricsCollector>();
builder.Services.AddSingleton<ReadinessChecker>();
builder.Services.AddSafeOutboundHttpClient("kt-witness", new OutboundHttpOptions
{
    MaxResponseBytes = GdotChat.Api.Services.KtWitnessCollectorService.MaxResponseBytes,
    Timeout = TimeSpan.FromSeconds(10),
});
builder.Services.AddHostedService<GdotChat.Api.Services.KtWitnessCollectorService>();

// Round 9: Server-to-Server Federation (OFF by default when Federation:Enabled = false)
var federationOpts = builder.Configuration.GetSection(FederationOptions.SectionName).Get<FederationOptions>() ?? new FederationOptions();
var federationKey = FederationSigningKeyResolver.Resolve(builder.Environment, federationOpts);
builder.Services.AddSingleton<GdotChat.Application.Federation.IFederationSigner>(
    federationKey.Seed is not null
        ? new GdotChat.Application.Federation.Ed25519FederationSigner(federationKey.Seed)
        : new GdotChat.Application.Federation.DisabledFederationSigner());
builder.Services.AddSingleton<GdotChat.Application.Federation.IFederationPeerRegistry, GdotChat.Application.Federation.FederationPeerRegistry>();
builder.Services.AddFederationState(federationOpts);
builder.Services.AddSingleton<GdotChat.Application.Federation.S2SRequestVerifier>();
builder.Services.AddScoped<S2SAuthFilter>();
builder.Services.AddSingleton<GdotChat.Application.Federation.IFederationRelayEncryptionKey>(
    FederationSigningKeyResolver.ResolveRelayEncryptionKey(federationOpts, federationKey.Seed));
builder.Services.AddSingleton<GdotChat.Infrastructure.Federation.IFederationHttpClient, GdotChat.Infrastructure.Federation.FederationHttpClient>();
builder.Services.AddScoped<GdotChat.Application.Interfaces.IGroupDeliveryAccessPropagator, GdotChat.Api.Services.FederationGroupSyncPropagator>();
builder.Services.AddSingleton<GdotChat.Application.Federation.IRemoteDeviceListResolver, GdotChat.Infrastructure.Federation.RemoteDeviceListResolver>();
builder.Services.AddHostedService<GdotChat.Infrastructure.Federation.FederatedOutboxWorker>();
builder.Services.AddHostedService<GdotChat.Infrastructure.Federation.MeshRouteGossipWorker>();

// Phase 1 identity (always on since the step-11 cutover) + KT signing key (required outside Development/Testing).
// Test hooks need BOTH the Testing environment and GDOT_TEST_HOOKS=1; config cannot switch them on.
var testHooksEnabled = builder.Environment.IsEnvironment("Testing")
    && Environment.GetEnvironmentVariable("GDOT_TEST_HOOKS") == "1";
builder.Services.Configure<IdentityOptions>(opts =>
{
    builder.Configuration.GetSection(IdentityOptions.SectionName).Bind(opts);
    opts.TestHooksEnabled = testHooksEnabled;
});
var ktKey = KtSigningKeyResolver.Resolve(
    builder.Environment,
    builder.Configuration[$"{KtOptions.SectionName}:SigningKey"],
    builder.Configuration[$"{KtOptions.SectionName}:DevelopmentKeyFile"]);
builder.Services.AddSingleton<GdotChat.Application.Transparency.IKtSigner>(new GdotChat.Application.Transparency.Ed25519KtSigner(ktKey.Seed));
var sealedSenderOpts = builder.Configuration.GetSection(SealedSenderOptions.SectionName).Get<SealedSenderOptions>() ?? new SealedSenderOptions();
var senderCertKey = sealedSenderOpts.Enabled
    ? SenderCertSigningKeyResolver.Resolve(
        builder.Environment,
        builder.Configuration[$"{SealedSenderOptions.SectionName}:CertSigningKey"],
        builder.Configuration[$"{SealedSenderOptions.SectionName}:DevelopmentKeyFile"])
    : new SenderCertSigningKeyResolver.Result(
        System.Security.Cryptography.RandomNumberGenerator.GetBytes(32),
        new byte[32],
        "disabled");
builder.Services.AddSingleton<GdotChat.Application.SealedSender.ISenderCertSigner>(new GdotChat.Application.SealedSender.Ed25519SenderCertSigner(senderCertKey.Seed));

var attachmentOptions = builder.Configuration.GetSection(AttachmentOptions.SectionName).Get<AttachmentOptions>()
    ?? new AttachmentOptions();
var historyBlobOptions = builder.Configuration.GetSection(HistoryBlobOptions.SectionName).Get<HistoryBlobOptions>()
    ?? new HistoryBlobOptions();
var profilePhotoOptions = builder.Configuration.GetSection(ProfilePhotoOptions.SectionName).Get<ProfilePhotoOptions>()
    ?? new ProfilePhotoOptions();
// SEC-05: HSTS settings (UseHsts itself runs only outside Development/Testing).
var securityHeadersOptions = builder.Configuration.GetSection(SecurityHeadersOptions.SectionName).Get<SecurityHeadersOptions>()
    ?? new SecurityHeadersOptions();
builder.Services.AddHsts(hsts =>
{
    hsts.MaxAge = TimeSpan.FromDays(Math.Max(1, securityHeadersOptions.HstsMaxAgeDays));
    hsts.IncludeSubDomains = securityHeadersOptions.HstsIncludeSubDomains;
    hsts.Preload = securityHeadersOptions.HstsPreload;
});
var tlsOptions = builder.Configuration.GetSection(TlsOptions.SectionName).Get<TlsOptions>();
builder.WebHost.ConfigureKestrel(kestrel =>
{
    KestrelTlsConfigurator.Configure(kestrel, tlsOptions);
    // SEC-05: never advertise "Server: Kestrel".
    kestrel.AddServerHeader = false;
    // SEC-43 Option 3: global 2 MiB body-size cap. Chunk-upload endpoints opt out with
    // [DisableRequestSizeLimit] and enforce their own runtime IHttpMaxRequestBodySizeFeature limit.
    kestrel.Limits.MaxRequestBodySize = GlobalRequestBodySizeMiddleware.GlobalMaxRequestBodyBytes;
});

builder.Services.AddInfrastructure(builder.Configuration, builder.Environment);
GdotChat.Api.Extensions.PirStatusExtensions.AddPirStatus(builder.Services, builder.Configuration);
var mvcBuilder = builder.Services.AddControllers();
if (!testHooksEnabled)
{
    // SEC-68: exclude TestHooksController from MVC discovery completely when disabled.
    mvcBuilder.ConfigureApplicationPartManager(parts =>
        parts.FeatureProviders.Add(new GdotChat.Api.Controllers.ExcludeTestHooksControllerFeatureProvider()));
}
builder.Services.AddEndpointsApiExplorer();
builder.Services.AddSwaggerGen(c =>
{
    c.SwaggerDoc("v1", new OpenApiInfo { Title = "Gdot Chat API", Version = "0.4.0" });
    c.AddSecurityDefinition("Bearer", new OpenApiSecurityScheme
    {
        In = ParameterLocation.Header,
        Description = "JWT Authorization header",
        Name = "Authorization",
        Type = SecuritySchemeType.Http,
        Scheme = "bearer",
        BearerFormat = "JWT",
    });
    c.AddSecurityRequirement(document => new OpenApiSecurityRequirement
    {
        [new OpenApiSecuritySchemeReference("Bearer", document)] = []
    });
});

var jwt = builder.Configuration.GetSection(JwtOptions.SectionName).Get<JwtOptions>()
    ?? new JwtOptions();
// SEC-02: no hard-coded key. See JwtSigningKeyResolver for the rules per environment.
var signingKeyResolution = JwtSigningKeyResolver.Resolve(
    builder.Environment,
    jwt.SigningKey,
    BindAddresses.FromConfiguration(builder.Configuration),
    builder.Configuration["Jwt:DevelopmentKeyFile"]);
var signingKeyMaterial = signingKeyResolution.Key;
var signingKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(signingKeyMaterial));
// Keep options.SigningKey in sync for JwtTokenService / RefreshSuccessorProtector (IOptions<JwtOptions>).
jwt.SigningKey = signingKeyMaterial;
builder.Services.PostConfigure<JwtOptions>(opts => opts.SigningKey = signingKeyMaterial);
// SEC-20: optional previous key, trusted for validation only during a rotation grace window.
var previousSigningKeyMaterial = JwtSigningKeyResolver.ResolvePrevious(builder.Environment, jwt.PreviousSigningKey);
var refreshProtectorKeyMaterial = JwtSigningKeyResolver.ResolveRefreshProtectorKey(builder.Environment, jwt.RefreshProtectorKey);
builder.Services.PostConfigure<JwtOptions>(opts =>
{
    opts.PreviousSigningKey = previousSigningKeyMaterial;
    opts.RefreshProtectorKey = refreshProtectorKeyMaterial;
});
var issuerSigningKeys = new List<SecurityKey> { signingKey };
if (previousSigningKeyMaterial is not null
    && !string.Equals(previousSigningKeyMaterial, signingKeyMaterial, StringComparison.Ordinal))
{
    issuerSigningKeys.Add(new SymmetricSecurityKey(Encoding.UTF8.GetBytes(previousSigningKeyMaterial)));
}

builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = jwt.Issuer,
            ValidateAudience = true,
            ValidAudience = jwt.Audience,
            ValidateIssuerSigningKey = true,
            // SEC-20: primary key plus (during rotation) the previous key. Tokens are only ever signed with the primary.
            IssuerSigningKeys = issuerSigningKeys,
            ValidateLifetime = true,
            ClockSkew = TimeSpan.FromMinutes(1),
        };

        options.Events = new JwtBearerEvents
        {
            OnMessageReceived = context =>
            {
                // Prefer Items (redacted query) then raw query for hub WebSockets only.
                var path = context.HttpContext.Request.Path;
                if (!path.StartsWithSegments("/hubs"))
                    return Task.CompletedTask;

                if (context.HttpContext.Items.TryGetValue(
                        AccessTokenQueryRedactionMiddleware.HubAccessTokenItemKey,
                        out var stored)
                    && stored is string itemToken
                    && !string.IsNullOrEmpty(itemToken))
                {
                    context.Token = itemToken;
                    return Task.CompletedTask;
                }

                var accessToken = context.Request.Query["access_token"];
                if (!string.IsNullOrEmpty(accessToken))
                    context.Token = accessToken;
                return Task.CompletedTask;
            },
            // SEC-04: a logged-out (deactivated) device's still-unexpired access tokens stop working
            // immediately — REST and SignalR (re)connects alike.
            OnTokenValidated = async context =>
            {
                var principal = context.Principal;
                var deviceClaim = principal?.FindFirstValue("device_id");
                var userClaim = principal?.FindFirstValue(ClaimTypes.NameIdentifier)
                    ?? principal?.FindFirstValue("sub");
                if (!Guid.TryParse(deviceClaim, out var deviceId) || !Guid.TryParse(userClaim, out var userId))
                {
                    context.Fail("Access token has no user/device.");
                    return;
                }

                var db = context.HttpContext.RequestServices.GetRequiredService<DbContext>();
                var device = await db.Set<Device>()
                    .AsNoTracking()
                    .Where(d => d.Id == deviceId && d.UserId == userId && !d.User.IsDeleted && (d.State == GdotChat.Domain.Enums.DeviceState.Active || d.State == GdotChat.Domain.Enums.DeviceState.Pending))
                    .Select(d => new { d.State, d.ActivatesAt, d.AppVersion })
                    .FirstOrDefaultAsync(context.HttpContext.RequestAborted);
                if (device is null)
                {
                    context.Fail("Device is logged out.");
                    return;
                }
                // P2-07: remember the app version this device runs (own-device view only). Written only
                // when it changed, so normal requests add no database write.
                var reported = ClientVersionGateMiddleware.RecordableVersion(
                    context.HttpContext.Request.Headers[ClientVersionGateMiddleware.HeaderName].ToString());
                if (reported is not null && !string.Equals(reported, device.AppVersion, StringComparison.Ordinal))
                {
                    await db.Set<Device>()
                        .Where(d => d.Id == deviceId)
                        .ExecuteUpdateAsync(s => s.SetProperty(d => d.AppVersion, reported), context.HttpContext.RequestAborted);
                }
                // Decision 2026-12-06 (1): mark not-yet-activated pending devices ([RequireActiveDevice]).
                if (device.State == GdotChat.Domain.Enums.DeviceState.Pending
                    && !(device.ActivatesAt is { } at
                         && at <= context.HttpContext.RequestServices.GetRequiredService<GdotChat.Application.Identity.IdentityClock>().UtcNow)
                    && context.Principal?.Identity is ClaimsIdentity identity)
                {
                    identity.AddClaim(new Claim(RequireActiveDeviceAttribute.PendingClaim, "1"));
                }
            },
        };
    });

builder.Services.AddSingleton<IAuthorizationHandler, ScopeAuthorizationHandler>();
builder.Services.AddAuthorization(options => options.AddScopePolicies());
var signalROptions = builder.Configuration
    .GetSection(SignalROptions.SectionName)
    .Get<SignalROptions>() ?? new SignalROptions();
var signalRBuilder = builder.Services.AddSignalR(options =>
{
    // SEC-11: /hubs/messages is server-push-only; cap incoming hub frame size explicitly.
    options.MaximumReceiveMessageSize = signalROptions.GetNormalizedMaximumReceiveMessageSizeBytes();
});
if (signalROptions.HasRedisBackplane)
{
    var redisPrefix = signalROptions.GetNormalizedChannelPrefix();
    signalRBuilder.AddStackExchangeRedis(signalROptions.RedisConnectionString!, options =>
    {
        options.Configuration.ChannelPrefix = RedisChannel.Literal(redisPrefix);
        options.Configuration.AbortOnConnectFail = false;
    });
}

// SEC-02: any-origin CORS only in Development. Everywhere else only Cors:AllowedOrigins (none = no CORS).
var corsAllowedOrigins = (builder.Configuration.GetSection("Cors:AllowedOrigins").Get<string[]>() ?? [])
    .Select(o => o.Trim().TrimEnd('/'))
    .Where(o => o.Length > 0)
    .ToArray();
if (!builder.Environment.IsDevelopment() && corsAllowedOrigins.Contains("*"))
    throw new InvalidOperationException(
        "Cors:AllowedOrigins must list explicit origins outside Development (\"*\" is not allowed).");
builder.Services.AddCors(options =>
{
    options.AddPolicy("DevCors", policy =>
        policy.AllowAnyHeader().AllowAnyMethod().AllowAnyOrigin()
            .WithExposedHeaders("X-Has-More", "X-Next-After-Epoch"));
    options.AddPolicy("ConfiguredCors", policy =>
        policy.WithOrigins(corsAllowedOrigins).AllowAnyHeader().AllowAnyMethod()
            .WithExposedHeaders("X-Has-More", "X-Next-After-Epoch"));
});

// SEC-02: trusted reverse proxy. Validated now so a malformed IP/CIDR fails startup, never widens trust.
var reverseProxyOptions = ForwardedHeadersConfigurator.Read(builder.Configuration);
ForwardedHeadersConfigurator.Configure(new ForwardedHeadersOptions(), reverseProxyOptions);
builder.Services.AddSingleton(Microsoft.Extensions.Options.Options.Create(reverseProxyOptions));
builder.Services.Configure<ForwardedHeadersOptions>(o => ForwardedHeadersConfigurator.Configure(o, reverseProxyOptions));
// SEC-02 privacy: per-process HMAC key for IP rate-limit partitions (raw IPs never stored as keys).
builder.Services.AddSingleton<IpPartitionKeyHasher>();

var rateLimitOptions = builder.Configuration.GetSection(RateLimitOptions.SectionName).Get<RateLimitOptions>()
    ?? new RateLimitOptions();

builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;

    // SEC-42 / SEC-48: return Retry-After (integer seconds) on every 429 from GlobalLimiter or named policies.
    options.OnRejected = (context, _) =>
    {
        // SEC-39: never mutate headers/status after a response has already started.
        if (context.HttpContext.Response.HasStarted)
            return ValueTask.CompletedTask;

        var retryAfterSeconds = 1;
        if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
            retryAfterSeconds = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds));

        context.HttpContext.Response.Headers.RetryAfter =
            retryAfterSeconds.ToString(CultureInfo.InvariantCulture);
        context.HttpContext.Response.StatusCode = StatusCodes.Status429TooManyRequests;
        return ValueTask.CompletedTask;
    };

    // SEC-42 / SEC-48: generous global safety-net limiter. Composes with named endpoint policies
    // (ASP.NET Core acquires both). Exempts internal ops paths (/health, /ready, /metrics) and
    // /v1/s2s/* (already rate-limited per peer by S2SAuthFilter).
    options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(httpContext =>
    {
        var path = httpContext.Request.Path;
        if (IsInternalOpsPath(path) || path.StartsWithSegments("/v1/s2s", StringComparison.OrdinalIgnoreCase))
            return RateLimitPartition.GetNoLimiter("exempt");

        return RateLimitPartition.GetFixedWindowLimiter(
            GlobalPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.GlobalPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.GlobalWindowSeconds)),
                QueueLimit = 0,
            });
    });

    options.AddPolicy("auth-register", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.AuthRegisterPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.AuthRegisterWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("auth-login", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.AuthLoginPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.AuthLoginWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("link-create", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.LinkCreatePermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.LinkCreateWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("link-poll", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.LinkPollPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.LinkPollWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("username-check", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.UsernameCheckPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.UsernameCheckWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("auth-refresh", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.AuthRefreshPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.AuthRefreshWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("messages-send", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.MessagesSendPermitLimit,
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));

    options.AddPolicy("users-search", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            UserPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.UsersSearchPermitLimit,
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));

    options.AddPolicy("groups-create", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.GroupsCreatePermitLimit,
                Window = TimeSpan.FromHours(1),
                QueueLimit = 0,
            }));
    options.AddPolicy("groups-mutate", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.GroupsMutatePermitLimit,
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));
    options.AddPolicy("groups-send", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.GroupsSendPermitLimit,
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));


    options.AddPolicy("sealed-cert", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.SealedCertPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.SealedCertWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("sealed-send-ip", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.SealedSendIpPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.SealedSendIpWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("sealed-group-send-ip", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.SealedGroupSendIpPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.SealedGroupSendIpWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("sealed-upload-token", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.SealedUploadTokenPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.SealedUploadTokenWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("sealed-attachments-ip", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.SealedAttachmentIpPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.SealedAttachmentIpWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("session-reset", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.SessionResetPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.SessionResetWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("attachments-create", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = attachmentOptions.CreatePermitLimit,
                Window = TimeSpan.FromHours(1),
                QueueLimit = 0,
            }));

    options.AddPolicy("attachments-chunk-upload", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = attachmentOptions.ChunkPermitLimit,
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));

    options.AddPolicy("attachments-chunk-download-anon", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, attachmentOptions.AnonymousChunkDownloadIpPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, attachmentOptions.AnonymousChunkDownloadWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("profile-photo-upload", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = profilePhotoOptions.UploadPermitLimit,
                Window = TimeSpan.FromHours(1),
                QueueLimit = 0,
            }));

    options.AddPolicy("profile-photo-download-anon", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, profilePhotoOptions.AnonymousDownloadIpPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, profilePhotoOptions.AnonymousDownloadWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("profile-photo-delete", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = profilePhotoOptions.DeletePermitLimit,
                Window = TimeSpan.FromHours(1),
                QueueLimit = 0,
            }));

    // PIR private online status: declarative per-device limits on top of the per-user PirStatusRateLimiter.
    var pirStatusRateOptions = builder.Configuration.GetSection(PirStatusOptions.SectionName).Get<PirStatusOptions>() ?? new PirStatusOptions();
    options.AddPolicy("pir-status-write", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, pirStatusRateOptions.WritePermitLimitPerMinute),
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));
    options.AddPolicy("pir-status-session-key", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, pirStatusRateOptions.SessionKeyPermitLimitPerMinute),
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));
    options.AddPolicy("pir-status-query", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, pirStatusRateOptions.QueryPermitLimitPerMinute),
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));
    options.AddPolicy("pir-status-s2s", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            httpContext.Items.TryGetValue(S2SAuthFilter.OriginDomainItemKey, out var pirPeer) && pirPeer is string pirPeerDomain
                ? $"pir-s2s:peer:{pirPeerDomain}"
                : IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, pirStatusRateOptions.QueryPermitLimitPerMinute),
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));

    // SEC-12: privacy-hashed IP rate limits for anonymous Key Transparency & APK update endpoints.
    options.AddPolicy("kt-public", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.KtPublicPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.KtPublicWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("kt-witness", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.KtWitnessPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.KtWitnessWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("updates-manifest", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.UpdatesManifestPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.UpdatesManifestWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("updates-apk", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            IpPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.UpdatesApkPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.UpdatesApkWindowSeconds)),
                QueueLimit = 0,
            }));

    // SEC-08: per-device limits for push token writes and outbound push probes.
    options.AddPolicy("push-token", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.PushTokenPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.PushTokenWindowSeconds)),
                QueueLimit = 0,
            }));
    options.AddPolicy("push-probe", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.PushProbePermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.PushProbeWindowSeconds)),
                QueueLimit = 0,
            }));

    // Phase 3 round 1b: chat-history segments (own limits, separate from media).
    options.AddPolicy("history-create", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = historyBlobOptions.CreatePermitLimit,
                Window = TimeSpan.FromHours(1),
                QueueLimit = 0,
            }));

    options.AddPolicy("history-chunk", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = historyBlobOptions.ChunkPermitLimit,
                Window = TimeSpan.FromMinutes(1),
                QueueLimit = 0,
            }));

    // SEC-01: Layer 1 per-device rate limits on /v1/federation/* proxy endpoints.
    options.AddPolicy("federation-lookup", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.FederationLookupPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.FederationLookupWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("federation-send", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.FederationSendPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.FederationSendWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("federation-media", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.FederationMediaPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.FederationMediaWindowSeconds)),
                QueueLimit = 0,
            }));

    // SEC-22: per-user rate limits for GDPR data export and permanent account deletion.
    options.AddPolicy("account-export", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            UserPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.AccountExportPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.AccountExportWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("account-delete", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            UserPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.AccountDeletePermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.AccountDeleteWindowSeconds)),
                QueueLimit = 0,
            }));

    // SEC-26: per-device limit for pre-key batch uploads.
    options.AddPolicy("prekey-upload", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = rateLimitOptions.PreKeyUploadPermitLimit,
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.PreKeyUploadWindowSeconds)),
                QueueLimit = 0,
            }));

    // SEC-42 / SEC-48: explicit policies for previously unprotected write and sensitive GET endpoints.
    // All permit limits and windows are clamped to >= 1 so misconfiguration cannot disable limiting or throw.
    options.AddPolicy("message-ack", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.MessageAckPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.MessageAckWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("messages-pending", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.MessagesPendingPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.MessagesPendingWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("attachment-lifecycle", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.AttachmentLifecyclePermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.AttachmentLifecycleWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("history-blob-lifecycle", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.HistoryBlobLifecyclePermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.HistoryBlobLifecycleWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("link-session-approve", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            UserPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.LinkSessionApprovePermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.LinkSessionApproveWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("link-session-read", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.LinkSessionReadPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.LinkSessionReadWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("auth-session", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.AuthSessionPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.AuthSessionWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("delivery-access-update", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.DeliveryAccessUpdatePermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.DeliveryAccessUpdateWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("group-read", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.GroupReadPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.GroupReadWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("account-read", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.AccountReadPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.AccountReadWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("kt-read", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.KtReadPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.KtReadWindowSeconds)),
                QueueLimit = 0,
            }));

    options.AddPolicy("profile-read", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            DevicePartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.ProfileReadPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.ProfileReadWindowSeconds)),
                QueueLimit = 0,
            }));

    // SEC-33: per-caller pre-key bundle fetch budget (partitioned by userId to match prior semantics).
    // Process-local per instance; Redis-backed distributed limiting is a future Backlog item.
    options.AddPolicy("prekey-fetch", httpContext =>
        RateLimitPartition.GetFixedWindowLimiter(
            UserPartition(httpContext),
            _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = Math.Max(1, rateLimitOptions.PreKeyFetchCallerPermitLimit),
                Window = TimeSpan.FromSeconds(Math.Max(1, rateLimitOptions.PreKeyFetchCallerWindowSeconds)),
                QueueLimit = 0,
            }));
});

// P2-07: fail fast on a Client:MinVersion below the 0.4.0 protocol floor (or not a version).
ClientVersionGateMiddleware.ResolveMinVersion(builder.Configuration);

var app = builder.Build();

app.Logger.LogInformation(
    "JWT signing key source: {Source}{Location}",
    signingKeyResolution.Source,
    signingKeyResolution.KeyFilePath is null ? "" : $" ({signingKeyResolution.KeyFilePath})");

if (ktKey.Seed is not null)
{
    app.Logger.LogInformation(
        "Multi-device identity ON. KT signing key source: {Source}{Location}. KT public key (pin in lib/config.ts): {PublicKey}",
        ktKey.Source,
        ktKey.KeyFilePath is null ? "" : $" ({ktKey.KeyFilePath})",
        Convert.ToBase64String(app.Services.GetRequiredService<GdotChat.Application.Transparency.IKtSigner>().PublicKey));
}
if (testHooksEnabled)
    app.Logger.LogWarning("GDOT_TEST_HOOKS=1: test-only endpoints under /v1/test-hooks are enabled.");
if (federationOpts.Enabled
    && !app.Environment.IsEnvironment("Testing")
    && app.Services.GetService<IConnectionMultiplexer>() is null)
{
    app.Logger.LogWarning(
        "Federation is enabled without Redis (SignalR:RedisConnectionString / Federation:RedisConnectionString). "
        + "Federation and mesh state (nonce cache, rate limiters, circuit breaker, routing table) is process-local "
        + "and requires single-replica deployment.");
}

var migrateOnStartup = app.Configuration.GetValue<bool?>("Database:MigrateOnStartup")
    ?? (app.Environment.IsDevelopment() || app.Environment.IsEnvironment("Testing"));
if (migrateOnStartup)
{
    using var scope = app.Services.CreateScope();
    var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
    await db.Database.MigrateAsync();
}

// SEC-02: first, so redirection, rate limiting and logging see the real client IP and scheme.
if (reverseProxyOptions.Enabled)
    app.UseForwardedHeaders();
// SEC-05: right after forwarded headers so every response (errors, 429s, redirects) gets them.
app.UseMiddleware<SecurityHeadersMiddleware>();
// Swagger (Development only) sits after the security headers so its UI responses get them too.
if (app.Environment.IsDevelopment())
{
    app.UseSwagger();
    app.UseSwaggerUI();
}
app.UseMiddleware<AccessTokenQueryRedactionMiddleware>();
app.UseMiddleware<HttpMetricsMiddleware>();
app.UseMiddleware<ExceptionHandlingMiddleware>();
// LAN phones use http://<ip>:5066; redirecting to HTTPS breaks fetch (untrusted dev cert).
if (!app.Environment.IsDevelopment() && !app.Environment.IsEnvironment("Testing"))
{
    if (securityHeadersOptions.Enabled && securityHeadersOptions.EnableHsts)
        app.UseHsts();
    app.UseWhen(
        ctx => !IsInternalOpsPath(ctx.Request.Path),
        branch => branch.UseHttpsRedirection());
}
app.UseRouting();
// SEC-43 Option 3: enforce the 2 MiB global cap across non-Kestrel hosts (e.g. TestServer) as well.
app.UseMiddleware<GlobalRequestBodySizeMiddleware>();
if (app.Environment.IsDevelopment())
    app.UseCors("DevCors");
else if (corsAllowedOrigins.Length > 0)
    app.UseCors("ConfiguredCors");
// After CORS so a 426 still carries the CORS headers a web client needs to read it.
app.UseMiddleware<ClientVersionGateMiddleware>();
app.UseAuthentication();
// BUG-02: after routing (endpoint policies) and authentication (partitions read the user/device).
app.UseRateLimiter();
app.UseAuthorization();

app.MapGet("/health", () => Results.Ok(new { status = "ok" })).AllowAnonymous();

app.MapGet("/ready", async (
    AppDbContext db,
    GdotChat.Application.Interfaces.IAttachmentStorage storage,
    IServiceProvider sp,
    IConfiguration config,
    IHostEnvironment env,
    ReadinessChecker checker,
    CancellationToken ct) =>
{
    var (isReady, pgStatus, minioStatus) = await checker.CheckAsync(db, storage, sp, config, env, ct);
    var payload = new
    {
        status = isReady ? "ready" : "not_ready",
        checks = new { postgres = pgStatus, minio = minioStatus },
    };
    return isReady
        ? Results.Ok(payload)
        : Results.Json(payload, statusCode: StatusCodes.Status503ServiceUnavailable);
}).AllowAnonymous();

// SEC-49: explicit .AllowAnonymous() because /metrics uses non-JWT network protection:
// MetricsAccessGuard rejects forwarded headers and restricts access to loopback/private/configured
// CIDRs, and Caddy blocks external /metrics requests with 404.
app.MapGet("/metrics", (
    HttpContext ctx,
    GdotMetricsCollector metrics,
    GdotChat.Infrastructure.Observability.DbSlowQueryMetrics dbSlowQueryMetrics,
    DeviceConnectionRegistry registry,
    Microsoft.Extensions.Options.IOptions<ObservabilityOptions> obsOptions,
    IHostEnvironment env) =>
{
    if (!MetricsAccessGuard.IsAllowed(ctx, obsOptions.Value, env.IsEnvironment("Testing")))
        return Results.StatusCode(StatusCodes.Status403Forbidden);

    var text = metrics.FormatPrometheus(registry.ActiveConnectionCount) + dbSlowQueryMetrics.FormatPrometheus();
    return Results.Text(text, "text/plain; version=0.0.4; charset=utf-8");
}).AllowAnonymous();

app.MapControllers();
// SEC-04: close the hub connection when its access token expires (no silent long-lived sockets).
app.MapHub<MessageRelayHub>("/hubs/messages", o => o.CloseOnAuthenticationExpiration = true);
// N4-09 Option 3: narrow-scope (notify-only) wake hub for locked-app background notifications.
app.MapHub<NotifyHub>("/hubs/notify", o => o.CloseOnAuthenticationExpiration = true);

app.Run();


// BUG-02 partitions. Authenticated callers get their own bucket; anonymous callers fall back to IP.
// SEC-02: the key is an HMAC of the (forwarded) client IP, never the plaintext address.
static string IpPartition(HttpContext ctx) =>
    ctx.RequestServices.GetRequiredService<IpPartitionKeyHasher>().PartitionKey(ctx.Connection.RemoteIpAddress);

static string? UserIdOf(HttpContext ctx) =>
    ctx.User.FindFirstValue(ClaimTypes.NameIdentifier) ?? ctx.User.FindFirstValue("sub");

static string UserPartition(HttpContext ctx) =>
    UserIdOf(ctx) is { Length: > 0 } userId ? "user:" + userId : IpPartition(ctx);

static string DevicePartition(HttpContext ctx) =>
    UserIdOf(ctx) is { Length: > 0 } userId && ctx.User.FindFirstValue("device_id") is { Length: > 0 } deviceId
        ? $"user:{userId}:device:{deviceId}"
        : IpPartition(ctx);

static string GlobalPartition(HttpContext ctx) =>
    UserIdOf(ctx) is { Length: > 0 } userId
        ? (ctx.User.FindFirstValue("device_id") is { Length: > 0 } deviceId
            ? $"global:user:{userId}:device:{deviceId}"
            : $"global:user:{userId}")
        : "global:" + IpPartition(ctx);

static bool IsInternalOpsPath(PathString path) =>
    path.Equals("/health", StringComparison.OrdinalIgnoreCase)
    || path.Equals("/ready", StringComparison.OrdinalIgnoreCase)
    || path.Equals("/metrics", StringComparison.OrdinalIgnoreCase);

public partial class Program;
