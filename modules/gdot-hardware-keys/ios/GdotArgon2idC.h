/* Bridge header exposing the shared C Argon2id (../common/gdot_argon2id.h) to Swift inside the pod. */
#ifndef GDOT_ARGON2ID_BRIDGE_H
#define GDOT_ARGON2ID_BRIDGE_H

#include <stddef.h>
#include <stdint.h>

int gdot_argon2id(const uint8_t *password, size_t password_len,
                  const uint8_t *salt, size_t salt_len,
                  const uint8_t *secret, size_t secret_len,
                  const uint8_t *ad, size_t ad_len,
                  uint32_t memory_kib, uint32_t passes, uint32_t lanes,
                  uint8_t *out, size_t out_len);

void gdot_secure_zero(void *ptr, size_t len);

#endif
