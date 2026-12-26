package expo.modules.gdotmesh

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.charset.StandardCharsets
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class MeshSecurityTest {
  private class RecordingListener : MeshTransportListener {
    val upserted = mutableListOf<MeshPeerRecord>()
    val lost = mutableListOf<Pair<String, String>>()
    val packets = mutableListOf<Triple<String, String, ByteArray>>()
    override fun onPeerUpserted(record: MeshPeerRecord) { upserted.add(record) }
    override fun onPeerTransportLost(peerId: String, transport: String) { lost.add(peerId to transport) }
    override fun onPacketReceived(peerId: String, transport: String, data: ByteArray) { packets.add(Triple(peerId, transport, data)) }
    override fun onPairStateChanged(peerId: String, state: String, reason: String?) {}
  }

  private val userAlice = "11111111-1111-4111-8111-111111111111"
  private val devAlice = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  private val userBob = "22222222-2222-4222-8222-222222222222"
  private val devBob = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  private val userStranger = "99999999-9999-4999-8999-999999999999"
  private val devStranger = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

  private fun makeCert(
    dsk: BeaconSigner,
    beacon: BeaconSigner,
    userId: String = userAlice,
    deviceId: String = devAlice,
    issuedAtSec: Long = 1_700_000_000L,
    expiresAtSec: Long = 1_700_086_400L,
  ): String = MeshBeaconAuth.buildSignedBeaconCert(
    dskSigner = dsk,
    beaconPublicKeyBytes = beacon.publicKeyBytes,
    userId = userId,
    deviceId = deviceId,
    issuedAtSec = issuedAtSec,
    expiresAtSec = expiresAtSec,
  )

  @Test
  fun validCertChainBeaconAndHandshakePromotePeer() {
    val nowSec = 1_700_000_100L
    val nowMs = TimeUnit.SECONDS.toMillis(nowSec)
    val localBeacon = EcP256BeaconSigner()
    val remoteBeacon = EcP256BeaconSigner()
    val remoteDsk = EcP256BeaconSigner()

    val cert = makeCert(remoteDsk, remoteBeacon, issuedAtSec = nowSec - 10, expiresAtSec = nowSec + 3600)
    val certBytes = cert.toByteArray(StandardCharsets.UTF_8)
    assertTrue("cert size must fit <= 512 bytes, got ${certBytes.size}", certBytes.size <= MeshBeaconAuth.MAX_CERT_BYTES)
    val certHash = MeshBeaconAuth.certHashHex16(cert)

    val beacon = MeshBeaconAuth.buildSignedBeacon(remoteBeacon, 45678, true, certHash, nowSec)
    val beaconBytes = beacon.toByteArray(StandardCharsets.UTF_8)
    assertTrue("beacon size must fit <= 512 bytes, got ${beaconBytes.size}", beaconBytes.size <= MeshBeaconAuth.MAX_BEACON_BYTES)

    val registry = MeshPeerRegistry()
    val listener = RecordingListener()
    val rateLimiter = IpTokenBucketLimiter()
    val replayCache = BeaconReplayCache()

    // Beacon alone records in unverifiedPeers (does NOT emit onPeerFound).
    val accepted = LanHotspotTransport.processBeaconPacket(
      raw = beaconBytes,
      senderIp = "192.168.1.42",
      localPeerId = localBeacon.peerId,
      registry = registry,
      listener = listener,
      rateLimiter = rateLimiter,
      replayCache = replayCache,
      nowMs = nowMs,
    )
    assertTrue(accepted)
    assertEquals(0, registry.size())
    assertEquals(1, registry.unverifiedSize())
    assertEquals(0, listener.upserted.size)

    // Handshake verifies cert against MIK-authorized device list snapshot -> TRUSTED.
    val dir = TrustedDeviceDirectory()
    dir.replaceSnapshot(
      knownUsers = setOf(userAlice),
      devices = listOf(TrustedDeviceKey(userAlice, devAlice, remoteDsk.publicKeyBytes)),
    )
    val (status, verified) = LanHotspotTransport.verifyHandshakeIdentity(
      remotePeerId = remoteBeacon.peerId,
      certBytes = certBytes,
      localPeerId = localBeacon.peerId,
      registry = registry,
      trustedDevices = dir,
      nowSec = nowSec,
    )
    assertEquals(CertTrustStatus.TRUSTED, status)
    assertNotNull(verified)
    assertEquals(userAlice, verified!!.userId)
    assertEquals(devAlice, verified.deviceId)
  }

  @Test
  fun rejectsExpiredCertAndExcessiveLifetime() {
    val nowSec = 1_700_000_100L
    val dsk = EcP256BeaconSigner()
    val beacon = EcP256BeaconSigner()

    // Expired cert
    val expired = makeCert(dsk, beacon, issuedAtSec = nowSec - 7200, expiresAtSec = nowSec - 1)
    assertNull(MeshBeaconAuth.parseAndVerifyBeaconCert(expired.toByteArray(StandardCharsets.UTF_8), nowSec))

    // Lifetime > 24h rejected by builder and parser
    var builderThrew = false
    try {
      makeCert(dsk, beacon, issuedAtSec = nowSec, expiresAtSec = nowSec + MeshBeaconAuth.MAX_CERT_LIFETIME_SECONDS + 1)
    } catch (_: IllegalArgumentException) {
      builderThrew = true
    }
    assertTrue(builderThrew)

    // Tampered >24h cert string rejected by parser
    val valid = makeCert(dsk, beacon, issuedAtSec = nowSec, expiresAtSec = nowSec + 3600)
    val parts = valid.split("|").toMutableList()
    parts[5] = (nowSec + MeshBeaconAuth.MAX_CERT_LIFETIME_SECONDS + 10).toString()
    assertNull(MeshBeaconAuth.parseAndVerifyBeaconCert(parts.joinToString("|").toByteArray(StandardCharsets.UTF_8), nowSec))
  }

  @Test
  fun rejectsCertFromDskNotInDeviceListAndRevokedDevice() {
    val nowSec = 1_700_000_100L
    val authorizedDsk = EcP256BeaconSigner()
    val rogueDsk = EcP256BeaconSigner()
    val beacon = EcP256BeaconSigner()
    val local = EcP256BeaconSigner()

    val dir = TrustedDeviceDirectory()
    // Known account with ONLY authorizedDsk for devAlice; devBob was revoked/removed.
    dir.replaceSnapshot(
      knownUsers = setOf(userAlice, userBob),
      devices = listOf(TrustedDeviceKey(userAlice, devAlice, authorizedDsk.publicKeyBytes)),
    )

    // 1. Rogue DSK claiming userAlice/devAlice -> REJECTED (DSK mismatch)
    val rogueCert = makeCert(rogueDsk, beacon, userAlice, devAlice, nowSec - 5, nowSec + 3600)
    val (rogueStatus, _) = LanHotspotTransport.verifyHandshakeIdentity(
      beacon.peerId, rogueCert.toByteArray(StandardCharsets.UTF_8), local.peerId, MeshPeerRegistry(), dir, nowSec
    )
    assertEquals(CertTrustStatus.REJECTED, rogueStatus)

    // 2. Revoked device (userBob is in knownUsers, but devBob is absent from devices) -> REJECTED
    val revokedCert = makeCert(rogueDsk, beacon, userBob, devBob, nowSec - 5, nowSec + 3600)
    val (revokedStatus, _) = LanHotspotTransport.verifyHandshakeIdentity(
      beacon.peerId, revokedCert.toByteArray(StandardCharsets.UTF_8), local.peerId, MeshPeerRegistry(), dir, nowSec
    )
    assertEquals(CertTrustStatus.REJECTED, revokedStatus)

    // 3. Wrong userId/deviceId (authorizedDsk claiming wrong deviceId under known userAlice) -> REJECTED
    val wrongDevCert = makeCert(authorizedDsk, beacon, userAlice, devBob, nowSec - 5, nowSec + 3600)
    val (wrongDevStatus, _) = LanHotspotTransport.verifyHandshakeIdentity(
      beacon.peerId, wrongDevCert.toByteArray(StandardCharsets.UTF_8), local.peerId, MeshPeerRegistry(), dir, nowSec
    )
    assertEquals(CertTrustStatus.REJECTED, wrongDevStatus)
  }

  @Test
  fun rejectsBeaconKeyMismatchAndCertHashMismatch() {
    val nowSec = 1_700_000_100L
    val dsk = EcP256BeaconSigner()
    val realBeacon = EcP256BeaconSigner()
    val otherBeacon = EcP256BeaconSigner()
    val local = EcP256BeaconSigner()

    val cert = makeCert(dsk, realBeacon, issuedAtSec = nowSec - 5, expiresAtSec = nowSec + 3600)
    val certBytes = cert.toByteArray(StandardCharsets.UTF_8)

    // Beacon key mismatch (expectedPeerId belongs to otherBeacon)
    assertNull(
      MeshBeaconAuth.parseAndVerifyBeaconCert(certBytes, nowSec, expectedPeerId = otherBeacon.peerId)
    )
    assertNull(
      MeshBeaconAuth.parseAndVerifyBeaconCert(certBytes, nowSec, expectedBeaconPubKey = otherBeacon.publicKeyBytes)
    )

    // certHash mismatch against previously received UDP beacon
    val registry = MeshPeerRegistry()
    registry.upsertUnverified(realBeacon.peerId, "lan", TimeUnit.SECONDS.toMillis(nowSec)) { r ->
      r.certHashHex16 = "deadbeef01234567"
    }
    val dir = TrustedDeviceDirectory()
    dir.replaceSnapshot(setOf(userAlice), listOf(TrustedDeviceKey(userAlice, devAlice, dsk.publicKeyBytes)))
    val (status, _) = LanHotspotTransport.verifyHandshakeIdentity(
      realBeacon.peerId, certBytes, local.peerId, registry, dir, nowSec
    )
    assertEquals(CertTrustStatus.REJECTED, status)
  }

  @Test
  fun unknownSenderQuarantinedAt16WithoutEvictingVerifiedPeers() {
    val nowSec = 1_700_000_100L
    val nowMs = TimeUnit.SECONDS.toMillis(nowSec)
    val local = EcP256BeaconSigner()
    val strangerDsk = EcP256BeaconSigner()
    val strangerBeacon = EcP256BeaconSigner()

    val dir = TrustedDeviceDirectory()
    dir.replaceSnapshot(setOf(userAlice), emptyList()) // stranger userId NOT in knownUsers

    val registry = MeshPeerRegistry()
    // Populate 64 verified peers
    for (i in 0 until MeshPeerRegistry.MAX_PEERS) {
      registry.upsert("gdot-%032x".format(i), "lan", nowMs + i)
    }
    assertEquals(64, registry.size())

    val strangerCert = makeCert(strangerDsk, strangerBeacon, userStranger, devStranger, nowSec - 5, nowSec + 3600)
    val (status, verified) = LanHotspotTransport.verifyHandshakeIdentity(
      strangerBeacon.peerId, strangerCert.toByteArray(StandardCharsets.UTF_8), local.peerId, registry, dir, nowSec
    )
    assertEquals(CertTrustStatus.UNVERIFIED_UNKNOWN_SENDER, status)
    assertNotNull(verified)

    // Flood 25 unknown senders into quarantine bucket -> capped at 16, verified stays 64.
    for (i in 0 until 25) {
      registry.upsertUnverified("gdot-f%031x".format(i), "lan", nowMs + i)
    }
    assertEquals(MeshPeerRegistry.MAX_UNVERIFIED_PEERS, registry.unverifiedSize())
    assertEquals(64, registry.size())
  }

  @Test
  fun certRefreshRequiresReVerificationOnNewCertHash() {
    val nowSec = 1_700_000_100L
    val nowMs = TimeUnit.SECONDS.toMillis(nowSec)
    val local = EcP256BeaconSigner()
    val dsk = EcP256BeaconSigner()
    val beacon = EcP256BeaconSigner()

    val cert1 = makeCert(dsk, beacon, issuedAtSec = nowSec - 100, expiresAtSec = nowSec + 3600)
    val hash1 = MeshBeaconAuth.certHashHex16(cert1)
    val cert2 = makeCert(dsk, beacon, issuedAtSec = nowSec, expiresAtSec = nowSec + 7200)
    val hash2 = MeshBeaconAuth.certHashHex16(cert2)

    val registry = MeshPeerRegistry()
    val listener = RecordingListener()
    val rl = IpTokenBucketLimiter()
    val rc = BeaconReplayCache()

    // Already verified with hash1
    registry.upsert(beacon.peerId, "lan", nowMs) { r ->
      r.certHashHex16 = hash1
      r.verifiedUserId = userAlice
      r.verifiedDeviceId = devAlice
    }

    // Beacon with same hash1 refreshes verified peer
    val b1 = MeshBeaconAuth.buildSignedBeacon(beacon, 45001, false, hash1, nowSec)
    assertTrue(LanHotspotTransport.processBeaconPacket(b1.toByteArray(StandardCharsets.UTF_8), "10.0.0.5", local.peerId, registry, listener, rl, rc, nowMs))
    assertEquals(1, listener.upserted.size)
    assertEquals("10.0.0.5", registry.get(beacon.peerId)?.lanAddress)

    // Beacon with rotated hash2 does NOT emit onPeerFound; queued as unverified for re-handshake
    val b2 = MeshBeaconAuth.buildSignedBeacon(beacon, 45002, false, hash2, nowSec + 1)
    assertTrue(LanHotspotTransport.processBeaconPacket(b2.toByteArray(StandardCharsets.UTF_8), "10.0.0.6", local.peerId, registry, listener, rl, rc, nowMs + 1000))
    assertEquals(1, listener.upserted.size)
    assertEquals(hash2, registry.getUnverified(beacon.peerId)?.certHashHex16)
  }

  @Test
  fun rejectsLegacyGdotMesh1ReplayOversizedBadPortAndRateLimits() {
    val nowSec = 1_700_000_100L
    val nowMs = TimeUnit.SECONDS.toMillis(nowSec)
    val local = EcP256BeaconSigner()
    val remote = EcP256BeaconSigner()
    val replay = BeaconReplayCache()
    val rl = IpTokenBucketLimiter(maxIps = 256, burst = 2.0, refillPerSecond = 0.0)
    val registry = MeshPeerRegistry()
    val listener = RecordingListener()

    // Legacy unsigned GDOTMESH1 rejected
    val legacy = "GDOTMESH1|${remote.peerId}|45678|0".toByteArray(StandardCharsets.UTF_8)
    assertNull(MeshBeaconAuth.parseAndVerifyBeacon(legacy, local.peerId, nowSec, replay))

    // Oversized > 512 bytes rejected
    assertNull(MeshBeaconAuth.parseAndVerifyBeacon(ByteArray(MeshBeaconAuth.MAX_BEACON_BYTES + 1), local.peerId, nowSec, replay))

    // Out-of-range port rejected
    assertFalse(MeshBeaconAuth.isValidPort(80))
    assertFalse(MeshBeaconAuth.isValidPort(70000))

    // Valid beacon accepted once, replay rejected
    val hash = "0123456789abcdef"
    val valid = MeshBeaconAuth.buildSignedBeacon(remote, 45678, false, hash, nowSec, "1122334455667788")
    assertNotNull(MeshBeaconAuth.parseAndVerifyBeacon(valid.toByteArray(StandardCharsets.UTF_8), local.peerId, nowSec, replay))
    assertNull(MeshBeaconAuth.parseAndVerifyBeacon(valid.toByteArray(StandardCharsets.UTF_8), local.peerId, nowSec, replay))

    // Per-IP token bucket limits floods (burst = 2)
    val b1 = MeshBeaconAuth.buildSignedBeacon(remote, 45678, false, hash, nowSec, "0000000000000001").toByteArray(StandardCharsets.UTF_8)
    val b2 = MeshBeaconAuth.buildSignedBeacon(remote, 45678, false, hash, nowSec, "0000000000000002").toByteArray(StandardCharsets.UTF_8)
    val b3 = MeshBeaconAuth.buildSignedBeacon(remote, 45678, false, hash, nowSec, "0000000000000003").toByteArray(StandardCharsets.UTF_8)
    val r2 = BeaconReplayCache()
    assertTrue(LanHotspotTransport.processBeaconPacket(b1, "192.168.1.9", local.peerId, registry, listener, rl, r2, nowMs))
    assertTrue(LanHotspotTransport.processBeaconPacket(b2, "192.168.1.9", local.peerId, registry, listener, rl, r2, nowMs))
    assertFalse(LanHotspotTransport.processBeaconPacket(b3, "192.168.1.9", local.peerId, registry, listener, rl, r2, nowMs))
  }

  @Test
  fun nsdTxtCarriesCertHashAndFull37CharName() {
    val nowSec = 1_700_000_100L
    val local = EcP256BeaconSigner()
    val remote = EcP256BeaconSigner()
    val name = LanHotspotTransport.formatNsdServiceName(remote.peerId)
    assertEquals(37, name.length)
    assertFalse(name.startsWith("gdot-gdot-"))

    val hash = "abcdef0123456789"
    val txt = MeshBeaconAuth.buildSignedNsdTxt(remote, hash, nowSec)
    val verified = MeshBeaconAuth.verifyNsdTxt(txt, name, local.peerId, nowSec)
    assertNotNull(verified)
    assertEquals(remote.peerId, verified!!.peerId)
    assertEquals(hash, verified.certHashHex16)

    // Tampered certHash rejected
    val badTxt = txt.toMutableMap().apply { this["ch"] = "0000000000000000" }
    assertNull(MeshBeaconAuth.verifyNsdTxt(badTxt, name, local.peerId, nowSec))
  }

  @Test
  fun boundedExecutorClosesSocketOnRejection() {
    val closed = AtomicBoolean(false)
    val closeable = java.io.Closeable { closed.set(true) }
    val exec = MeshExecutors.newBoundedExecutor("test", 1, 1, 1)
    exec.shutdownNow()
    var threw = false
    try {
      MeshExecutors.executeOrClose(exec, closeable) {}
    } catch (_: RejectedExecutionException) {
      threw = true
    }
    assertFalse("executeOrClose should swallow rejection after closing", threw)
    assertTrue(closed.get())
  }
}
