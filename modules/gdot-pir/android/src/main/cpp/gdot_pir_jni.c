#include <jni.h>
#include <stdint.h>
#include "gdot_pir_ffi.h"
#define SLOT_BYTES 32

JNIEXPORT jbyteArray JNICALL Java_expo_modules_gdotpir_GdotPirModule_jniEncryptSlot(
    JNIEnv *env, jobject thiz, jbyteArray keyArr, jint slotIndex, jboolean online, jlong unixS) {
  (void)thiz;
  jbyte *key = (*env)->GetByteArrayElements(env, keyArr, NULL);
  uint8_t out[SLOT_BYTES];
  int32_t rc = gdot_pir_encrypt_slot((const uint8_t *)key, (uint32_t)slotIndex, online ? 1 : 0, (uint64_t)unixS, out, SLOT_BYTES);
  (*env)->ReleaseByteArrayElements(env, keyArr, key, JNI_ABORT);
  if (rc != 0) return NULL;
  jbyteArray res = (*env)->NewByteArray(env, SLOT_BYTES);
  (*env)->SetByteArrayRegion(env, res, 0, SLOT_BYTES, (const jbyte *)out);
  return res;
}

JNIEXPORT jlongArray JNICALL Java_expo_modules_gdotpir_GdotPirModule_jniDecryptSlot(
    JNIEnv *env, jobject thiz, jbyteArray keyArr, jint slotIndex, jbyteArray slotArr) {
  (void)thiz;
  jbyte *key = (*env)->GetByteArrayElements(env, keyArr, NULL);
  jbyte *slot = (*env)->GetByteArrayElements(env, slotArr, NULL);
  jsize slotLen = (*env)->GetArrayLength(env, slotArr);
  uint8_t online = 0; uint64_t bucket = 0;
  int32_t rc = gdot_pir_decrypt_slot((const uint8_t *)key, (uint32_t)slotIndex, (const uint8_t *)slot, (size_t)slotLen, &online, &bucket);
  (*env)->ReleaseByteArrayElements(env, keyArr, key, JNI_ABORT);
  (*env)->ReleaseByteArrayElements(env, slotArr, slot, JNI_ABORT);
  if (rc != 0) return NULL;
  jlong vals[2] = { (jlong)online, (jlong)bucket };
  jlongArray res = (*env)->NewLongArray(env, 2);
  (*env)->SetLongArrayRegion(env, res, 0, 2, vals);
  return res;
}

JNIEXPORT jobjectArray JNICALL Java_expo_modules_gdotpir_GdotPirModule_jniCreateSession(
    JNIEnv *env, jobject thiz, jbyteArray seedArr) {
  (void)thiz;
  jbyte *seed = (*env)->GetByteArrayElements(env, seedArr, NULL);
  jsize seedLen = (*env)->GetArrayLength(env, seedArr);
  PirClientSession *sess = NULL; uint8_t *ybPtr = NULL; size_t ybLen = 0;
  int32_t rc = gdot_pir_session_create((const uint8_t *)seed, (size_t)seedLen, &sess, &ybPtr, &ybLen);
  (*env)->ReleaseByteArrayElements(env, seedArr, seed, JNI_ABORT);
  if (rc != 0) return NULL;
  jbyteArray ybArr = (*env)->NewByteArray(env, (jsize)ybLen);
  (*env)->SetByteArrayRegion(env, ybArr, 0, (jsize)ybLen, (const jbyte *)ybPtr);
  gdot_pir_buffer_free(ybPtr, ybLen);
  jclass objCls = (*env)->FindClass(env, "java/lang/Object");
  jclass longCls = (*env)->FindClass(env, "java/lang/Long");
  jmethodID longInit = (*env)->GetMethodID(env, longCls, "<init>", "(J)V");
  jobject handleObj = (*env)->NewObject(env, longCls, longInit, (jlong)(uintptr_t)sess);
  jobjectArray out = (*env)->NewObjectArray(env, 2, objCls, NULL);
  (*env)->SetObjectArrayElement(env, out, 0, handleObj);
  (*env)->SetObjectArrayElement(env, out, 1, ybArr);
  return out;
}

JNIEXPORT jbyteArray JNICALL Java_expo_modules_gdotpir_GdotPirModule_jniBuildRegisteredQuery(
    JNIEnv *env, jobject thiz, jlong handle, jlong numSlots, jlong slotIndex) {
  (void)thiz;
  uint8_t *qPtr = NULL; size_t qLen = 0;
  if (gdot_pir_session_build_registered_query((const PirClientSession *)(uintptr_t)handle, (uint64_t)numSlots, (uint64_t)slotIndex, &qPtr, &qLen) != 0) return NULL;
  jbyteArray qArr = (*env)->NewByteArray(env, (jsize)qLen);
  (*env)->SetByteArrayRegion(env, qArr, 0, (jsize)qLen, (const jbyte *)qPtr);
  gdot_pir_buffer_free(qPtr, qLen);
  return qArr;
}

JNIEXPORT jbyteArray JNICALL Java_expo_modules_gdotpir_GdotPirModule_jniBuildStatelessQuery(
    JNIEnv *env, jobject thiz, jlong handle, jlong numSlots, jlong slotIndex) {
  (void)thiz;
  uint8_t *qPtr = NULL; size_t qLen = 0;
  if (gdot_pir_session_build_stateless_query((const PirClientSession *)(uintptr_t)handle, (uint64_t)numSlots, (uint64_t)slotIndex, &qPtr, &qLen) != 0) return NULL;
  jbyteArray qArr = (*env)->NewByteArray(env, (jsize)qLen);
  (*env)->SetByteArrayRegion(env, qArr, 0, (jsize)qLen, (const jbyte *)qPtr);
  gdot_pir_buffer_free(qPtr, qLen);
  return qArr;
}

JNIEXPORT jbyteArray JNICALL Java_expo_modules_gdotpir_GdotPirModule_jniExtractSlot(
    JNIEnv *env, jobject thiz, jlong handle, jbyteArray respArr) {
  (void)thiz;
  jbyte *resp = (*env)->GetByteArrayElements(env, respArr, NULL);
  jsize respLen = (*env)->GetArrayLength(env, respArr);
  uint8_t out[SLOT_BYTES];
  int32_t rc = gdot_pir_session_extract_slot((const PirClientSession *)(uintptr_t)handle, (const uint8_t *)resp, (size_t)respLen, out, SLOT_BYTES);
  (*env)->ReleaseByteArrayElements(env, respArr, resp, JNI_ABORT);
  if (rc != 0) return NULL;
  jbyteArray res = (*env)->NewByteArray(env, SLOT_BYTES);
  (*env)->SetByteArrayRegion(env, res, 0, SLOT_BYTES, (const jbyte *)out);
  return res;
}

JNIEXPORT void JNICALL Java_expo_modules_gdotpir_GdotPirModule_jniFreeSession(
    JNIEnv *env, jobject thiz, jlong handle) {
  (void)env; (void)thiz;
  gdot_pir_session_free((PirClientSession *)(uintptr_t)handle);
}
