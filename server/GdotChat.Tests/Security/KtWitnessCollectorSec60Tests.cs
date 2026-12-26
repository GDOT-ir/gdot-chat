using System.Net;
using System.Net.Http.Headers;
using System.Text;
using GdotChat.Api.Services;
using GdotChat.Application.Options;
using GdotChat.Infrastructure.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Options;
using Xunit;

namespace GdotChat.Tests.Security;

public sealed class KtWitnessCollectorSec60Tests
{
    private sealed class FakeEnvironment : IHostEnvironment
    {
        public string EnvironmentName { get; set; } = Environments.Production;
        public string ApplicationName { get; set; } = "GdotChat.Api";
        public string ContentRootPath { get; set; } = "/";
        public Microsoft.Extensions.FileProviders.IFileProvider ContentRootFileProvider { get; set; } = null!;
    }

    private sealed class StubHttpMessageHandler : HttpMessageHandler
    {
        private readonly Func<HttpRequestMessage, HttpResponseMessage> _handler;
        public int CallCount { get; private set; }

        public StubHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> handler) => _handler = handler;

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            CallCount++;
            return Task.FromResult(_handler(request));
        }
    }

    private sealed class UnknownLengthStreamContent : HttpContent
    {
        private readonly byte[] _data;
        public UnknownLengthStreamContent(byte[] data) => _data = data;

        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            stream.WriteAsync(_data, 0, _data.Length);

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
    }

    [Fact]
    public async Task SafeClient_EnforcesHttpsNoRedirectSsrfAnd64KiBCap()
    {
        var services = new ServiceCollection();
        services.AddSafeOutboundHttpClient("kt-witness", new OutboundHttpOptions
        {
            MaxResponseBytes = KtWitnessCollectorService.MaxResponseBytes,
            Timeout = TimeSpan.FromSeconds(10),
        });
        await using var sp = services.BuildServiceProvider();
        var factory = sp.GetRequiredService<IHttpClientFactory>();
        using var client = factory.CreateClient("kt-witness");

        Assert.Equal(64 * 1024, client.MaxResponseContentBufferSize);
        Assert.Equal(TimeSpan.FromSeconds(10), client.Timeout);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            client.GetAsync("http://witness.example.com/cosignature"));

        var loopEx = await Assert.ThrowsAnyAsync<Exception>(() =>
            client.GetAsync("https://127.0.0.1:443/cosignature"));
        Assert.Contains("SSRF", loopEx.ToString(), StringComparison.OrdinalIgnoreCase);

        var privEx = await Assert.ThrowsAnyAsync<Exception>(() =>
            client.GetAsync("https://10.0.0.1:443/cosignature"));
        Assert.Contains("SSRF", privEx.ToString(), StringComparison.OrdinalIgnoreCase);

        var opts = sp.GetRequiredService<IOptionsMonitor<HttpClientFactoryOptions>>().Get("kt-witness");
        Assert.NotEmpty(opts.HttpMessageHandlerBuilderActions);
    }

    [Fact]
    public async Task FetchCosignatureJsonAsync_DoesNotFollowRedirects()
    {
        var handler = new StubHttpMessageHandler(_ =>
        {
            var r = new HttpResponseMessage(HttpStatusCode.Found);
            r.Headers.Location = new Uri("https://169.254.169.254/latest/meta-data/");
            return r;
        });
        using var client = new HttpClient(handler);

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            KtWitnessCollectorService.FetchCosignatureJsonAsync(client, "https://witness.example.com/cosig", CancellationToken.None));
        Assert.Contains("redirect", ex.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(1, handler.CallCount);
    }

    [Fact]
    public async Task FetchCosignatureJsonAsync_RejectsOversizedHeaderAndStreamResponses()
    {
        var headerHandler = new StubHttpMessageHandler(_ =>
        {
            var payload = new byte[KtWitnessCollectorService.MaxResponseBytes + 1];
            Array.Fill(payload, (byte)'a');
            var resp = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new ByteArrayContent(payload),
            };
            resp.Content.Headers.ContentLength = payload.Length;
            return resp;
        });
        using var headerClient = new HttpClient(headerHandler);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            KtWitnessCollectorService.FetchCosignatureJsonAsync(headerClient, "https://witness.example.com/cosig", CancellationToken.None));

        var streamHandler = new StubHttpMessageHandler(_ =>
        {
            var payload = new byte[KtWitnessCollectorService.MaxResponseBytes + 512];
            Array.Fill(payload, (byte)'b');
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new UnknownLengthStreamContent(payload),
            };
        });
        using var streamClient = new HttpClient(streamHandler);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            KtWitnessCollectorService.FetchCosignatureJsonAsync(streamClient, "https://witness.example.com/cosig", CancellationToken.None));
    }

    [Fact]
    public async Task FetchCosignatureJsonAsync_AcceptsValidAndExactBoundaryResponses()
    {
        const string json = "{\"witnessId\":\"w1\",\"treeSize\":42}";
        var okHandler = new StubHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(json, Encoding.UTF8, new MediaTypeHeaderValue("application/json")),
        });
        using var okClient = new HttpClient(okHandler);
        var body = await KtWitnessCollectorService.FetchCosignatureJsonAsync(okClient, "https://witness.example.com/cosig", CancellationToken.None);
        Assert.Equal(json, body);

        var boundaryPayload = new string('x', KtWitnessCollectorService.MaxResponseBytes);
        var boundaryHandler = new StubHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new UnknownLengthStreamContent(Encoding.UTF8.GetBytes(boundaryPayload)),
        });
        using var boundaryClient = new HttpClient(boundaryHandler);
        var boundaryBody = await KtWitnessCollectorService.FetchCosignatureJsonAsync(boundaryClient, "https://witness.example.com/cosig", CancellationToken.None);
        Assert.Equal(KtWitnessCollectorService.MaxResponseBytes, boundaryBody.Length);
    }

    [Fact]
    public void KtOptionsValidator_EnforcesHttpsAndNoUserInfo()
    {
        var prod = new KtOptionsValidator(new FakeEnvironment { EnvironmentName = Environments.Production });
        var dev = new KtOptionsValidator(new FakeEnvironment { EnvironmentName = Environments.Development });

        Assert.True(prod.Validate(null, new KtOptions()).Succeeded);
        Assert.True(prod.Validate(null, new KtOptions
        {
            Witnesses = [new KtWitnessOption { Id = "w1", Url = "https://witness.example.com/cosig" }],
        }).Succeeded);

        var httpProd = prod.Validate(null, new KtOptions
        {
            Witnesses = [new KtWitnessOption { Id = "w1", Url = "http://witness.example.com/cosig" }],
        });
        Assert.True(httpProd.Failed);
        Assert.Contains("https://", httpProd.FailureMessage, StringComparison.OrdinalIgnoreCase);

        Assert.True(dev.Validate(null, new KtOptions
        {
            Witnesses = [new KtWitnessOption { Id = "w1", Url = "http://192.168.1.20:8088/cosig" }],
        }).Succeeded);

        Assert.True(prod.Validate(null, new KtOptions
        {
            Witnesses = [new KtWitnessOption { Id = "w1", Url = "https://user:pass@witness.example.com/cosig" }],
        }).Failed);
        Assert.True(prod.Validate(null, new KtOptions
        {
            Witnesses = [new KtWitnessOption { Id = "w1", Url = "/relative/path" }],
        }).Failed);
        Assert.True(dev.Validate(null, new KtOptions
        {
            Witnesses = [new KtWitnessOption { Id = "w1", Url = "ftp://witness.example.com/cosig" }],
        }).Failed);
    }

    [Fact]
    public void RealHost_InvalidWitnessUrl_FailsFastOnStart()
    {
        using var baseFactory = new EndpointSecurityGuardsTests.NoDbApiFactory();
        using var badHost = baseFactory.WithWebHostBuilder(b =>
        {
            b.UseSetting("Kt:Witnesses:0:Id", "bad-w");
            b.UseSetting("Kt:Witnesses:0:Url", "https://user:secret@witness.example.com/cosig");
        });
        Assert.Throws<OptionsValidationException>(() => badHost.CreateClient());
    }
}
