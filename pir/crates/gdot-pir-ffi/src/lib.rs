use std::slice;
use gdot_pir_core::protocol::PirClientSession;
use gdot_pir_core::slot::{decrypt_slot, encrypt_slot, StatusPayload, SLOT_BYTES};

#[no_mangle]
pub unsafe extern "C" fn gdot_pir_encrypt_slot(
    profile_key_ptr: *const u8,
    slot_index: u32,
    online: u8,
    unix_s: u64,
    out_ptr: *mut u8,
    out_len: usize,
) -> i32 {
    if profile_key_ptr.is_null() || out_ptr.is_null() || out_len < SLOT_BYTES { return -1; }
    let key_slice = slice::from_raw_parts(profile_key_ptr, 32);
    let mut key = [0u8; 32];
    key.copy_from_slice(key_slice);
    match encrypt_slot(&key, slot_index, StatusPayload { online: online != 0, last_active_bucket_unix_s: unix_s }) {
        Ok(ct) => { slice::from_raw_parts_mut(out_ptr, SLOT_BYTES).copy_from_slice(&ct); 0 }
        Err(_) => -2,
    }
}

#[no_mangle]
pub unsafe extern "C" fn gdot_pir_decrypt_slot(
    profile_key_ptr: *const u8,
    slot_index: u32,
    slot_ptr: *const u8,
    slot_len: usize,
    out_online: *mut u8,
    out_bucket_unix_s: *mut u64,
) -> i32 {
    if profile_key_ptr.is_null() || slot_ptr.is_null() || out_online.is_null() || out_bucket_unix_s.is_null() { return -1; }
    let key_slice = slice::from_raw_parts(profile_key_ptr, 32);
    let mut key = [0u8; 32];
    key.copy_from_slice(key_slice);
    let slot = slice::from_raw_parts(slot_ptr, slot_len);
    match decrypt_slot(&key, slot_index, slot) {
        Ok(p) => { *out_online = if p.online { 1 } else { 0 }; *out_bucket_unix_s = p.last_active_bucket_unix_s; 0 }
        Err(_) => -2,
    }
}

/// Create a brand-new ephemeral C2+ session (call ONCE per app session on a background thread).
/// Outputs opaque `PirClientSession*` and serialized `y_body` (~54 KB) to register on home server.
#[no_mangle]
pub unsafe extern "C" fn gdot_pir_session_create(
    w_seed_ptr: *const u8,
    w_seed_len: usize,
    out_session: *mut *mut PirClientSession,
    out_y_body_ptr: *mut *mut u8,
    out_y_body_len: *mut usize,
) -> i32 {
    if w_seed_ptr.is_null() || w_seed_len != 32 || out_session.is_null() || out_y_body_ptr.is_null() || out_y_body_len.is_null() { return -1; }
    let mut w_seed = [0u8; 32];
    w_seed.copy_from_slice(slice::from_raw_parts(w_seed_ptr, 32));
    let Ok(session) = PirClientSession::create(w_seed) else { return -2; };
    let Ok(y_body) = session.y_body_bytes() else { return -3; };
    let mut boxed = y_body.into_boxed_slice();
    *out_y_body_len = boxed.len();
    *out_y_body_ptr = boxed.as_mut_ptr();
    std::mem::forget(boxed);
    *out_session = Box::into_raw(Box::new(session));
    0
}

#[no_mangle]
pub unsafe extern "C" fn gdot_pir_session_build_registered_query(
    session_ptr: *const PirClientSession,
    num_slots: u64,
    slot_index: u64,
    out_query_ptr: *mut *mut u8,
    out_query_len: *mut usize,
) -> i32 {
    if session_ptr.is_null() || out_query_ptr.is_null() || out_query_len.is_null() { return -1; }
    let session = &*session_ptr;
    match session.build_registered_query(num_slots, slot_index) {
        Ok(q) => {
            let mut boxed = q.into_boxed_slice();
            *out_query_len = boxed.len();
            *out_query_ptr = boxed.as_mut_ptr();
            std::mem::forget(boxed);
            0
        }
        Err(_) => -2,
    }
}

#[no_mangle]
pub unsafe extern "C" fn gdot_pir_session_build_stateless_query(
    session_ptr: *const PirClientSession,
    num_slots: u64,
    slot_index: u64,
    out_query_ptr: *mut *mut u8,
    out_query_len: *mut usize,
) -> i32 {
    if session_ptr.is_null() || out_query_ptr.is_null() || out_query_len.is_null() { return -1; }
    let session = &*session_ptr;
    match session.build_stateless_query(num_slots, slot_index) {
        Ok(q) => {
            let mut boxed = q.into_boxed_slice();
            *out_query_len = boxed.len();
            *out_query_ptr = boxed.as_mut_ptr();
            std::mem::forget(boxed);
            0
        }
        Err(_) => -2,
    }
}

#[no_mangle]
pub unsafe extern "C" fn gdot_pir_session_extract_slot(
    session_ptr: *const PirClientSession,
    response_ptr: *const u8,
    response_len: usize,
    out_slot_ptr: *mut u8,
    out_slot_len: usize,
) -> i32 {
    if session_ptr.is_null() || response_ptr.is_null() || out_slot_ptr.is_null() || out_slot_len < SLOT_BYTES { return -1; }
    let session = &*session_ptr;
    let resp = slice::from_raw_parts(response_ptr, response_len);
    match session.extract_slot(resp) {
        Ok(slot) => { slice::from_raw_parts_mut(out_slot_ptr, SLOT_BYTES).copy_from_slice(&slot); 0 }
        Err(_) => -2,
    }
}

#[no_mangle]
pub unsafe extern "C" fn gdot_pir_session_free(session_ptr: *mut PirClientSession) {
    if !session_ptr.is_null() { drop(Box::from_raw(session_ptr)); }
}

#[no_mangle]
pub unsafe extern "C" fn gdot_pir_buffer_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 { drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len))); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gdot_pir_core::protocol::{decode_y_body, PirSnapshot, ServerGlobalCache};
    use gdot_pir_core::slot::FIXED_TEST_PROFILE_KEY;

    #[test]
    fn ffi_c2plus_session_registered_and_stateless_roundtrip() {
        let global = ServerGlobalCache::new_with_seed([0x77u8; 32]);
        let num_slots = 2048usize;
        let mut raw = vec![0u8; num_slots * SLOT_BYTES];
        let target = 73u32;
        let mut ct = [0u8; SLOT_BYTES];
        unsafe {
            assert_eq!(gdot_pir_encrypt_slot(FIXED_TEST_PROFILE_KEY.as_ptr(), target, 1, 1_767_100_500, ct.as_mut_ptr(), SLOT_BYTES), 0);
        }
        raw[target as usize * SLOT_BYTES..(target as usize + 1) * SLOT_BYTES].copy_from_slice(&ct);
        let snap = PirSnapshot::build(&raw, 1, &global).unwrap();

        unsafe {
            let mut sess: *mut PirClientSession = std::ptr::null_mut();
            let mut yb_ptr: *mut u8 = std::ptr::null_mut();
            let mut yb_len: usize = 0;
            assert_eq!(gdot_pir_session_create(global.w_seed.as_ptr(), 32, &mut sess, &mut yb_ptr, &mut yb_len), 0);
            let yb_slice = slice::from_raw_parts(yb_ptr, yb_len);
            let y_body = decode_y_body(yb_slice).unwrap();

            let mut q_ptr: *mut u8 = std::ptr::null_mut();
            let mut q_len: usize = 0;
            assert_eq!(gdot_pir_session_build_registered_query(sess, num_slots as u64, target as u64, &mut q_ptr, &mut q_len), 0);
            let resp = snap.answer_registered_query(&global, &y_body, slice::from_raw_parts(q_ptr, q_len)).unwrap();
            let mut out = [0u8; SLOT_BYTES];
            assert_eq!(gdot_pir_session_extract_slot(sess, resp.as_ptr(), resp.len(), out.as_mut_ptr(), SLOT_BYTES), 0);
            assert_eq!(out, ct);
            let mut online: u8 = 0; let mut bucket: u64 = 0;
            assert_eq!(gdot_pir_decrypt_slot(FIXED_TEST_PROFILE_KEY.as_ptr(), target, out.as_ptr(), SLOT_BYTES, &mut online, &mut bucket), 0);
            assert_eq!(online, 1);
            assert_eq!(bucket, 1_767_100_500);
            gdot_pir_buffer_free(q_ptr, q_len);
            gdot_pir_buffer_free(yb_ptr, yb_len);
            gdot_pir_session_free(sess);
        }
    }
}
