/*
 * Self-contained RFC 9106 Argon2id (version 0x13) shared by the Android (JNI) and iOS vaults.
 * All working memory is zeroized before it is released.
 */
#ifndef GDOT_ARGON2ID_H
#define GDOT_ARGON2ID_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define GDOT_ARGON2ID_OK 0
#define GDOT_ARGON2ID_ERR_PARAMS (-1)
#define GDOT_ARGON2ID_ERR_MEMORY (-2)

/* Upper bounds accepted by this implementation (the vault enforces its own, stricter bounds). */
#define GDOT_ARGON2ID_MAX_MEMORY_KIB (1024u * 1024u)
#define GDOT_ARGON2ID_MAX_PASSES 1024u
#define GDOT_ARGON2ID_MAX_LANES 255u
#define GDOT_ARGON2ID_MAX_OUT_LEN 4096u
#define GDOT_ARGON2ID_MAX_INPUT_LEN (1024u * 1024u)

/*
 * Derives out_len bytes into out. Any input pointer may be NULL when its length is 0.
 * Returns GDOT_ARGON2ID_OK on success; on failure out is left untouched.
 */
int gdot_argon2id(const uint8_t *password, size_t password_len,
                  const uint8_t *salt, size_t salt_len,
                  const uint8_t *secret, size_t secret_len,
                  const uint8_t *ad, size_t ad_len,
                  uint32_t memory_kib, uint32_t passes, uint32_t lanes,
                  uint8_t *out, size_t out_len);

/* Overwrites len bytes with zeros through volatile stores (never optimized away). */
void gdot_secure_zero(void *ptr, size_t len);

#ifdef __cplusplus
}
#endif

#endif /* GDOT_ARGON2ID_H */
