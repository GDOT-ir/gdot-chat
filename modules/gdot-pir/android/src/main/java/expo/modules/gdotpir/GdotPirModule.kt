package expo.modules.gdotpir

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class GdotPirModule : Module() {
  companion object {
    init {
      System.loadLibrary("gdot_pir_ffi")
      System.loadLibrary("gdot_pir_jni")
    }
  }

  private external fun jniEncryptSlot(key: ByteArray, slotIndex: Int, online: Boolean, unixS: Long): ByteArray
  private external fun jniDecryptSlot(key: ByteArray, slotIndex: Int, slot: ByteArray): LongArray
  private external fun jniCreateSession(wSeed: ByteArray): Array<Any>
  private external fun jniBuildRegisteredQuery(sessionHandle: Long, numSlots: Long, slotIndex: Long): ByteArray
  private external fun jniBuildStatelessQuery(sessionHandle: Long, numSlots: Long, slotIndex: Long): ByteArray
  private external fun jniExtractSlot(sessionHandle: Long, response: ByteArray): ByteArray
  private external fun jniFreeSession(sessionHandle: Long)

  override fun definition() = ModuleDefinition {
    Name("GdotPir")
    Function("encryptSlot") { keyB64: String, slotIndex: Int, online: Boolean, unixS: Double ->
      Base64.encodeToString(jniEncryptSlot(Base64.decode(keyB64, Base64.NO_WRAP), slotIndex, online, unixS.toLong()), Base64.NO_WRAP)
    }
    Function("decryptSlot") { keyB64: String, slotIndex: Int, slotB64: String ->
      val res = jniDecryptSlot(Base64.decode(keyB64, Base64.NO_WRAP), slotIndex, Base64.decode(slotB64, Base64.NO_WRAP))
      mapOf("online" to (res[0] != 0L), "lastActiveBucketUnixS" to res[1].toDouble())
    }
    // Runs once per session on a background thread (Expo AsyncFunction).
    AsyncFunction("createSessionAsync") { wSeedB64: String ->
      val pair = jniCreateSession(Base64.decode(wSeedB64, Base64.NO_WRAP))
      mapOf("sessionHandle" to (pair[0] as Long).toDouble(), "yBodyBase64" to Base64.encodeToString(pair[1] as ByteArray, Base64.NO_WRAP))
    }
    Function("buildRegisteredQuery") { handle: Double, numSlots: Double, slotIndex: Double ->
      Base64.encodeToString(jniBuildRegisteredQuery(handle.toLong(), numSlots.toLong(), slotIndex.toLong()), Base64.NO_WRAP)
    }
    Function("buildStatelessQuery") { handle: Double, numSlots: Double, slotIndex: Double ->
      Base64.encodeToString(jniBuildStatelessQuery(handle.toLong(), numSlots.toLong(), slotIndex.toLong()), Base64.NO_WRAP)
    }
    Function("extractSlot") { handle: Double, respB64: String ->
      Base64.encodeToString(jniExtractSlot(handle.toLong(), Base64.decode(respB64, Base64.NO_WRAP)), Base64.NO_WRAP)
    }
    Function("freeSession") { handle: Double -> jniFreeSession(handle.toLong()) }
  }
}
