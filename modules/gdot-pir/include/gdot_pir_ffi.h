#ifndef GDOT_PIR_FFI_H
#define GDOT_PIR_FFI_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct PirClientSession PirClientSession;
int32_t gdot_pir_encrypt_slot(const uint8_t *profile_key_ptr, uint32_t slot_index, uint8_t online, uint64_t unix_s, uint8_t *out_ptr, size_t out_len);
int32_t gdot_pir_decrypt_slot(const uint8_t *profile_key_ptr, uint32_t slot_index, const uint8_t *slot_ptr, size_t slot_len, uint8_t *out_online, uint64_t *out_bucket_unix_s);
int32_t gdot_pir_session_create(const uint8_t *w_seed_ptr, size_t w_seed_len, PirClientSession **out_session, uint8_t **out_y_body_ptr, size_t *out_y_body_len);
int32_t gdot_pir_session_build_registered_query(const PirClientSession *session_ptr, uint64_t num_slots, uint64_t slot_index, uint8_t **out_query_ptr, size_t *out_query_len);
int32_t gdot_pir_session_build_stateless_query(const PirClientSession *session_ptr, uint64_t num_slots, uint64_t slot_index, uint8_t **out_query_ptr, size_t *out_query_len);
int32_t gdot_pir_session_extract_slot(const PirClientSession *session_ptr, const uint8_t *response_ptr, size_t response_len, uint8_t *out_slot_ptr, size_t out_slot_len);
void gdot_pir_session_free(PirClientSession *session_ptr);
void gdot_pir_buffer_free(uint8_t *ptr, size_t len);
#ifdef __cplusplus
}
#endif
#endif
