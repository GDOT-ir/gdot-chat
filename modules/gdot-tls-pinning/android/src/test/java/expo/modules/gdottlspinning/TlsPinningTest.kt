package expo.modules.gdottlspinning

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.security.cert.X509Certificate
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.X509TrustManager

class TlsPinningTest {
  private lateinit var rootCa: HeldCertificate
  private lateinit var intermediateA: HeldCertificate
  private lateinit var intermediateB: HeldCertificate
  private lateinit var wrongCa: HeldCertificate
  private lateinit var leafA: HeldCertificate
  private lateinit var leafB: HeldCertificate
  private lateinit var leafWrong: HeldCertificate
  private lateinit var leafA2: HeldCertificate

  private val servers = mutableListOf<MockWebServer>()

  @Before
  fun setUp() {
    val host = InetAddress.getByName("localhost").canonicalHostName
    rootCa = HeldCertificate.Builder()
      .certificateAuthority(2)
      .commonName("GDOT Test Root CA")
      .build()
    intermediateA = HeldCertificate.Builder()
      .certificateAuthority(1)
      .commonName("GDOT Test Intermediate A")
      .signedBy(rootCa)
      .build()
    intermediateB = HeldCertificate.Builder()
      .certificateAuthority(1)
      .commonName("GDOT Test Intermediate B (Backup)")
      .signedBy(rootCa)
      .build()
    wrongCa = HeldCertificate.Builder()
      .certificateAuthority(1)
      .commonName("Rogue Public CA")
      .build()

    fun makeLeaf(cn: String, issuer: HeldCertificate): HeldCertificate =
      HeldCertificate.Builder()
        .commonName(cn)
        .addSubjectAlternativeName("localhost")
        .addSubjectAlternativeName("127.0.0.1")
        .addSubjectAlternativeName(host)
        .signedBy(issuer)
        .build()

    leafA = makeLeaf("server-a.gdot.test", intermediateA)
    leafA2 = makeLeaf("server-a2.gdot.test", intermediateA)
    leafB = makeLeaf("server-b.gdot.test", intermediateB)
    leafWrong = makeLeaf("rogue.gdot.test", wrongCa)
  }

  @After
  fun tearDown() {
    for (s in servers) {
      try {
        s.shutdown()
      } catch (_: Exception) {
      }
    }
    servers.clear()
  }

  private fun startTlsServer(leaf: HeldCertificate, vararg intermediates: X509Certificate): MockWebServer {
    val hc = HandshakeCertificates.Builder()
      .heldCertificate(leaf, *intermediates)
      .build()
    val server = MockWebServer()
    server.useHttps(hc.sslSocketFactory(), false)
    server.start(InetAddress.getByName("127.0.0.1"), 0)
    servers.add(server)
    return server
  }

  private fun buildClient(
    table: PinTable,
    systemTm: X509TrustManager = PinnedTrustManager.defaultSystemTrustManager(),
  ): OkHttpClient {
    val tm = PinnedTrustManager(table, systemTm)
    return PinnedOkHttp.applyTo(
      OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS),
      table,
      tm,
    ).build()
  }

  @Test
  fun anchorMode_acceptsPinnedPrivateIntermediateWithoutSystemTrust() {
    val server = startTlsServer(leafA, intermediateA.certificate)
    server.enqueue(MockResponse().setResponseCode(200).setBody("ok-anchor"))

    val table = PinTable()
    val pinA = PinTable.spkiPin(intermediateA.certificate)
    table.setPinsJson("""[{"host":"127.0.0.1","port":${server.port},"pins":["$pinA"],"mode":"anchor"}]""")

    val client = buildClient(table)
    client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/ping").build()).execute().use { res ->
      assertEquals(200, res.code)
      assertEquals("ok-anchor", res.body?.string())
    }
  }

  @Test
  fun anchorMode_refusesWrongCaAndRecordsPinMismatch() {
    val server = startTlsServer(leafWrong, wrongCa.certificate)
    server.enqueue(MockResponse().setResponseCode(200).setBody("should-not-read"))

    val table = PinTable()
    val pinA = PinTable.spkiPin(intermediateA.certificate)
    table.setPinsJson("""[{"host":"127.0.0.1","port":${server.port},"pins":["$pinA"],"mode":"anchor"}]""")

    val client = buildClient(table)
    try {
      client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/ping").build()).execute()
      fail("Expected SSLHandshakeException for wrong CA")
    } catch (_: SSLHandshakeException) {
      // expected
    }

    val failureJson = table.lastFailureJson("127.0.0.1")
    assertNotNull(failureJson)
    val obj = JSONObject(failureJson!!)
    assertEquals("pin_mismatch", obj.getString("reason"))
    val chainPins = obj.getJSONArray("chainPins")
    assertEquals(2, chainPins.length())
    assertEquals(PinTable.spkiPin(wrongCa.certificate), chainPins.getString(1))
  }

  @Test
  fun anchorMode_acceptsSignedRotatedBackupPin() {
    val server = startTlsServer(leafB, intermediateB.certificate)
    server.enqueue(MockResponse().setResponseCode(200).setBody("ok-rotated"))

    val table = PinTable()
    val pinA = PinTable.spkiPin(intermediateA.certificate)
    val pinB = PinTable.spkiPin(intermediateB.certificate)
    table.setPinsJson("""[{"host":"127.0.0.1","port":${server.port},"pins":["$pinA","$pinB"],"mode":"anchor"}]""")

    val client = buildClient(table)
    client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/ping").build()).execute().use { res ->
      assertEquals(200, res.code)
      assertEquals("ok-rotated", res.body?.string())
    }
  }

  @Test
  fun anchorMode_neverFallsBackToSystemTrustStore() {
    val server = startTlsServer(leafWrong, wrongCa.certificate)
    server.enqueue(MockResponse().setResponseCode(200).setBody("downgrade"))

    // Fake "system" TrustManager that trusts wrongCa (simulating a rogue OS-installed CA).
    val systemHc = HandshakeCertificates.Builder()
      .addTrustedCertificate(wrongCa.certificate)
      .build()
    val table = PinTable()
    val pinA = PinTable.spkiPin(intermediateA.certificate)
    table.setPinsJson("""[{"host":"127.0.0.1","port":${server.port},"pins":["$pinA"],"mode":"anchor"}]""")

    val client = buildClient(table, systemHc.trustManager)
    try {
      client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/ping").build()).execute()
      fail("Pinned host must NOT fall back to system trust store")
    } catch (_: SSLHandshakeException) {
      // expected
    }
    assertEquals("pin_mismatch", table.lastFailure("127.0.0.1")?.reason)
  }

  @Test
  fun unconfirmedHostWithEmptyPins_refusesAndRecordsNoPins() {
    val server = startTlsServer(leafA, intermediateA.certificate)
    server.enqueue(MockResponse().setResponseCode(200).setBody("nope"))

    val table = PinTable()
    table.setPinsJson("""[{"host":"127.0.0.1","port":${server.port},"pins":[],"mode":"anchor"}]""")

    val client = buildClient(table)
    try {
      client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/ping").build()).execute()
      fail("Expected refusal when pin list is empty")
    } catch (_: SSLHandshakeException) {
      // expected
    }
    assertEquals("no_pins", table.lastFailure("127.0.0.1")?.reason)
  }

  @Test
  fun forgedChainContainingPinnedIntermediate_isRefusedAsChainInvalid() {
    // Attacker sends leafWrong (signed by wrongCa) alongside the genuine pinned intermediateA.
    // Even though intermediateA's SPKI is in the chain array, leafWrong is NOT signed by intermediateA.
    val table = PinTable()
    val pinA = PinTable.spkiPin(intermediateA.certificate)
    table.setPinsJson("""[{"host":"forged.gdot.test","port":443,"pins":["$pinA"],"mode":"anchor"}]""")

    val tm = PinnedTrustManager(table)
    try {
      tm.verifyForHost(
        arrayOf(leafWrong.certificate, intermediateA.certificate),
        "ECDHE_RSA",
        "forged.gdot.test",
        443,
      )
      fail("Forged chain must be refused")
    } catch (_: java.security.cert.CertificateException) {
      // expected
    }
    val reason = table.lastFailure("forged.gdot.test")?.reason
    assertTrue("Expected pin_mismatch or chain_invalid, got $reason", reason == "pin_mismatch" || reason == "chain_invalid")
  }

  @Test
  fun hostnameMismatch_isRefusedAndRecordedAsHostname() {
    // Leaf cert has SANs for localhost / 127.0.0.1, NOT wrong-host.example
    val leafWrongHost = HeldCertificate.Builder()
      .commonName("other.gdot.test")
      .addSubjectAlternativeName("other.gdot.test")
      .signedBy(intermediateA)
      .build()
    val server = startTlsServer(leafWrongHost, intermediateA.certificate)
    server.enqueue(MockResponse().setResponseCode(200).setBody("nope"))

    val table = PinTable()
    val pinA = PinTable.spkiPin(intermediateA.certificate)
    table.setPinsJson("""[{"host":"127.0.0.1","port":${server.port},"pins":["$pinA"],"mode":"anchor"}]""")
    val client = buildClient(table)

    try {
      client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/ping").build()).execute()
      fail("Hostname mismatch must be refused")
    } catch (_: javax.net.ssl.SSLPeerUnverifiedException) {
      // expected
    }
    assertEquals("hostname", table.lastFailure("127.0.0.1")?.reason)
  }

  @Test
  fun leafMode_acceptsPinnedLeafAndRefusesDifferentLeafFromSameCa() {
    val serverA = startTlsServer(leafA, intermediateA.certificate)
    serverA.enqueue(MockResponse().setResponseCode(200).setBody("leaf-ok"))
    val serverA2 = startTlsServer(leafA2, intermediateA.certificate)
    serverA2.enqueue(MockResponse().setResponseCode(200).setBody("leaf-wrong"))

    val leafPin = PinTable.spkiPin(leafA.certificate)
    val table = PinTable()
    table.setPinsJson(
      """[
        {"host":"127.0.0.1","port":${serverA.port},"pins":["$leafPin"],"mode":"leaf"},
        {"host":"127.0.0.1","port":${serverA2.port},"pins":["$leafPin"],"mode":"leaf"}
      ]""",
    )
    val client = buildClient(table)

    client.newCall(Request.Builder().url("https://127.0.0.1:${serverA.port}/ok").build()).execute().use { res ->
      assertEquals(200, res.code)
      assertEquals("leaf-ok", res.body?.string())
    }

    try {
      client.newCall(Request.Builder().url("https://127.0.0.1:${serverA2.port}/bad").build()).execute()
      fail("Leaf mode must refuse a different leaf even from the same CA")
    } catch (_: SSLHandshakeException) {
      // expected
    }
    assertEquals("pin_mismatch", table.lastFailure("127.0.0.1")?.reason)
  }

  @Test
  fun webSocket_usesPinnedTlsAndRefusesWrongCa() {
    val goodServer = startTlsServer(leafA, intermediateA.certificate)
    goodServer.enqueue(
      MockResponse().withWebSocketUpgrade(
        object : WebSocketListener() {
          override fun onOpen(webSocket: WebSocket, response: Response) {
            webSocket.send("hello-ws")
          }
        },
      ),
    )
    val badServer = startTlsServer(leafWrong, wrongCa.certificate)
    badServer.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {}))

    val pinA = PinTable.spkiPin(intermediateA.certificate)
    val table = PinTable()
    table.setPinsJson(
      """[
        {"host":"127.0.0.1","port":${goodServer.port},"pins":["$pinA"],"mode":"anchor"},
        {"host":"127.0.0.1","port":${badServer.port},"pins":["$pinA"],"mode":"anchor"}
      ]""",
    )
    val client = buildClient(table)

    // 1) Good server WebSocket succeeds
    val msgLatch = CountDownLatch(1)
    val received = AtomicReference<String?>(null)
    val ws1 = client.newWebSocket(
      Request.Builder().url("https://127.0.0.1:${goodServer.port}/hubs/messages").build(),
      object : WebSocketListener() {
        override fun onMessage(webSocket: WebSocket, text: String) {
          received.set(text)
          msgLatch.countDown()
        }
      },
    )
    assertTrue("WebSocket did not receive message", msgLatch.await(5, TimeUnit.SECONDS))
    assertEquals("hello-ws", received.get())
    ws1.close(1000, "done")

    // 2) Bad server WebSocket fails with SSLHandshakeException
    val failLatch = CountDownLatch(1)
    val err = AtomicReference<Throwable?>(null)
    client.newWebSocket(
      Request.Builder().url("https://127.0.0.1:${badServer.port}/hubs/messages").build(),
      object : WebSocketListener() {
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          err.set(t)
          failLatch.countDown()
        }
      },
    )
    assertTrue("Bad WebSocket did not fail", failLatch.await(5, TimeUnit.SECONDS))
    assertTrue("Expected SSLHandshakeException, got ${err.get()}", err.get() is SSLHandshakeException)
  }

  @Test
  fun redirectGuard_refusesCrossHostAndHttpDowngrade_allowsSameHostHttps() {
    val server = startTlsServer(leafA, intermediateA.certificate)
    server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "https://evil.example/steal"))
    server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "http://127.0.0.1:${server.port}/cleartext"))
    server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "/final"))
    server.enqueue(MockResponse().setResponseCode(200).setBody("same-host-ok"))

    val pinA = PinTable.spkiPin(intermediateA.certificate)
    val table = PinTable()
    table.setPinsJson("""[{"host":"127.0.0.1","port":${server.port},"pins":["$pinA"],"mode":"anchor"}]""")
    val client = buildClient(table)

    // Cross-host redirect refused
    try {
      client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/r1").build()).execute()
      fail("Cross-host redirect from pinned host must be refused")
    } catch (e: IOException) {
      assertTrue(e.message?.contains("Refused redirect") == true)
    }

    // HTTP downgrade redirect refused
    try {
      client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/r2").build()).execute()
      fail("HTTP downgrade redirect from pinned host must be refused")
    } catch (e: IOException) {
      assertTrue(e.message?.contains("Refused redirect") == true)
    }

    // Same-host HTTPS redirect allowed
    client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/r3").build()).execute().use { res ->
      assertEquals(200, res.code)
      assertEquals("same-host-ok", res.body?.string())
    }
  }

  @Test
  fun probe_capturesPresentedCertificateChainWithoutSendingHttp() {
    val server = startTlsServer(leafA, intermediateA.certificate)

    val json = TlsProbe.probe("127.0.0.1", server.port)
    val obj = JSONObject(json)
    val chain = obj.getJSONArray("chain")
    assertEquals(2, chain.length())
    assertEquals(PinTable.spkiPin(leafA.certificate), chain.getJSONObject(0).getString("pin"))
    assertEquals(false, chain.getJSONObject(0).getBoolean("isCa"))
    assertEquals(PinTable.spkiPin(intermediateA.certificate), chain.getJSONObject(1).getString("pin"))
    assertEquals(true, chain.getJSONObject(1).getBoolean("isCa"))
    assertEquals(0, server.requestCount)
  }

  @Test
  fun unpinnedHost_delegatesToSystemTrustManager() {
    val server = startTlsServer(leafWrong, wrongCa.certificate)
    server.enqueue(MockResponse().setResponseCode(200).setBody("system-ok"))

    val systemHc = HandshakeCertificates.Builder()
      .addTrustedCertificate(wrongCa.certificate)
      .build()
    val table = PinTable() // empty: host is NOT pinned
    val client = buildClient(table, systemHc.trustManager)

    client.newCall(Request.Builder().url("https://127.0.0.1:${server.port}/unpinned").build()).execute().use { res ->
      assertEquals(200, res.code)
      assertEquals("system-ok", res.body?.string())
    }
  }
}
