/* JNI bridge for expo.modules.gdothardwarekeys.CArgon2id. Copies of inputs are zeroized before free. */
#include <jni.h>
#include <stdlib.h>

#include "gdot_argon2id.h"

static uint8_t *copy_in(JNIEnv *env, jbyteArray arr, jsize *len) {
  *len = (*env)->GetArrayLength(env, arr);
  if ((uint32_t)*len > GDOT_ARGON2ID_MAX_INPUT_LEN) return NULL;
  uint8_t *buf = (uint8_t *)malloc(*len > 0 ? (size_t)*len : 1);
  if (buf != NULL && *len > 0) (*env)->GetByteArrayRegion(env, arr, 0, *len, (jbyte *)buf);
  return buf;
}

static void wipe_free(uint8_t *buf, size_t len) {
  if (buf == NULL) return;
  gdot_secure_zero(buf, len);
  free(buf);
}

JNIEXPORT jint JNICALL Java_expo_modules_gdothardwarekeys_CArgon2id_nativeDerive(
    JNIEnv *env, jclass clazz, jbyteArray password, jbyteArray salt, jbyteArray secret,
    jbyteArray ad, jint memory_kib, jint passes, jint lanes, jbyteArray out) {
  (void)clazz;
  jbyteArray inputs[4] = {password, salt, secret, ad};
  uint8_t *bufs[4] = {NULL, NULL, NULL, NULL};
  jsize lens[4] = {0, 0, 0, 0};
  uint8_t *result = NULL;
  jsize out_len = 0;
  int rc = GDOT_ARGON2ID_ERR_PARAMS;

  if (out == NULL || memory_kib <= 0 || passes <= 0 || lanes <= 0) goto done;
  out_len = (*env)->GetArrayLength(env, out);
  if (out_len < 4 || (uint32_t)out_len > GDOT_ARGON2ID_MAX_OUT_LEN) goto done;

  for (int i = 0; i < 4; i++) {
    if (inputs[i] == NULL) goto done;
    bufs[i] = copy_in(env, inputs[i], &lens[i]);
    if (bufs[i] == NULL) {
      if ((uint32_t)lens[i] <= GDOT_ARGON2ID_MAX_INPUT_LEN) rc = GDOT_ARGON2ID_ERR_MEMORY;
      goto done;
    }
  }
  result = (uint8_t *)malloc((size_t)out_len);
  if (result == NULL) {
    rc = GDOT_ARGON2ID_ERR_MEMORY;
    goto done;
  }
  rc = gdot_argon2id(bufs[0], (size_t)lens[0], bufs[1], (size_t)lens[1], bufs[2], (size_t)lens[2],
                     bufs[3], (size_t)lens[3], (uint32_t)memory_kib, (uint32_t)passes,
                     (uint32_t)lanes, result, (size_t)out_len);
  if (rc == GDOT_ARGON2ID_OK) (*env)->SetByteArrayRegion(env, out, 0, out_len, (const jbyte *)result);

done:
  for (int i = 0; i < 4; i++) wipe_free(bufs[i], (size_t)lens[i]);
  wipe_free(result, (size_t)out_len);
  return rc;
}
