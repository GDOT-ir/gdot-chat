pub mod protocol;
pub mod slot;

#[cfg(test)]
mod tests {
    use crate::protocol::{PirClientSession, PirError, PirSnapshot, ServerGlobalCache, MAX_QUERY_BYTES};
    use crate::slot::SLOT_BYTES;

    #[test]
    fn malformed_and_oversized_queries_rejected() {
        let global = ServerGlobalCache::new_with_seed([0x11u8; 32]);
        let raw = vec![0u8; 2048 * SLOT_BYTES];
        let snap = PirSnapshot::build(&raw, 1, &global).unwrap();
        assert!(snap.answer_stateless_query(&global, &[0xde, 0xad, 0xbe, 0xef]).is_err());
        let huge = vec![0u8; MAX_QUERY_BYTES + 1];
        assert!(matches!(snap.answer_stateless_query(&global, &huge), Err(PirError::QueryTooLarge(_))));
        let sess = PirClientSession::create(global.w_seed).unwrap();
        assert!(matches!(sess.build_registered_query(2048, 2048), Err(PirError::IndexOutOfRange { .. })));
    }
}
