mod http;
mod unix;
mod store;

use std::env;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use store::{SlotStore, DEFAULT_BOARD_THRESHOLD, DEFAULT_SLOT_TTL_SECS};
use tracing::{error, info};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "gdot_pir_server=info".into()))
        .init();
    let num_slots: usize = env::var("GDOT_PIR_NUM_SLOTS").ok().and_then(|v| v.parse().ok()).unwrap_or(2048);
    let board_threshold: usize = env::var("GDOT_PIR_BOARD_THRESHOLD").ok().and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_BOARD_THRESHOLD);
    let rebuild_secs: u64 = env::var("GDOT_PIR_REBUILD_INTERVAL_SECS").ok().and_then(|v| v.parse().ok()).unwrap_or(30);
    let store = Arc::new(SlotStore::new(num_slots, board_threshold, DEFAULT_SLOT_TTL_SECS)?);
    let bg_store = Arc::clone(&store);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(rebuild_secs));
        interval.tick().await;
        loop {
            interval.tick().await;
            let s = Arc::clone(&bg_store);
            match tokio::task::spawn_blocking(move || s.rebuild_snapshot(None)).await {
                Ok(Ok(epoch)) => info!(snapshot_epoch = epoch, "rebuilt PIR snapshot"),
                Ok(Err(e)) => error!(error = %e, "PIR snapshot rebuild failed"),
                Err(e) => error!(error = %e, "PIR snapshot rebuild task panicked"),
            }
        }
    });
    let app = http::build_router(store);
    if let Ok(sock_path) = env::var("GDOT_PIR_SOCKET") {
        let path = PathBuf::from(&sock_path);
        if path.exists() { let _ = std::fs::remove_file(&path); }
        info!(socket = %sock_path, num_slots, "gdot-pir-server listening on Unix socket");
        unix::serve_unix(&path, app).await?;
    } else {
        let bind_addr = env::var("GDOT_PIR_BIND").unwrap_or_else(|_| "127.0.0.1:9105".to_string());
        let listener = tokio::net::TcpListener::bind(&bind_addr).await?;
        info!(bind = %bind_addr, num_slots, "gdot-pir-server listening on loopback TCP");
        axum::serve(listener, app).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use gdot_pir_core::protocol::{PirClientSession, MAX_QUERY_BYTES};
    use gdot_pir_core::slot::{decrypt_slot, encrypt_slot, StatusPayload, SLOT_BYTES};
    use http_body_util::BodyExt;
    use rand::RngCore;
    use store::{DEFAULT_BOARD_THRESHOLD, DEFAULT_SLOT_TTL_SECS};
    use tower::ServiceExt;

    #[tokio::test]
    async fn full_http_lifecycle_c2plus_registered_stateless_and_wipe() {
        let store = Arc::new(SlotStore::new(2048, 0, DEFAULT_SLOT_TTL_SECS).unwrap());
        let app = http::build_router(Arc::clone(&store));
        let mut profile_key = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut profile_key);
        let target_idx: usize = 777;
        let payload = StatusPayload { online: true, last_active_bucket_unix_s: 1_767_200_100 };
        let slot_ct = encrypt_slot(&profile_key, target_idx as u32, payload).unwrap();

        let res = app.clone().oneshot(Request::builder().method("PUT").uri(format!("/v1/pir/slots/{target_idx}")).body(Body::from(slot_ct.to_vec())).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);

        let res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pir/rebuild").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let res = app.clone().oneshot(Request::builder().method("GET").uri("/v1/pir/board").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::CONFLICT);

        let sess = PirClientSession::create(store.global.w_seed).unwrap();
        let y_body = sess.y_body_bytes().unwrap();
        // Query before registration returns 404 so client knows to register
        let reg_q = sess.build_registered_query(2048, target_idx as u64).unwrap();
        let res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pir/query/sess-1").body(Body::from(reg_q.clone())).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);

        // Register y_body once
        let res = app.clone().oneshot(Request::builder().method("PUT").uri("/v1/pir/sessions/sess-1").body(Body::from(y_body)).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert_eq!(store.meta().cached_sessions, 1);

        // Registered query succeeds with ~32.1 KB packed response
        let res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pir/query/sess-1").body(Body::from(reg_q)).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let resp_bytes = res.into_body().collect().await.unwrap().to_bytes();
        assert!(resp_bytes.len() < 36 * 1024);
        let recovered = sess.extract_slot(&resp_bytes).unwrap();
        assert_eq!(recovered, slot_ct);
        let dec = decrypt_slot(&profile_key, target_idx as u32, &recovered).unwrap();
        assert!(dec.online);
        assert_eq!(dec.last_active_bucket_unix_s, StatusPayload::round_timestamp(1_767_200_100));

        // Stateless query (federated path) also succeeds without session registration
        let sl_q = sess.build_stateless_query(2048, target_idx as u64).unwrap();
        let res_sl = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pir/query").body(Body::from(sl_q)).unwrap()).await.unwrap();
        assert_eq!(res_sl.status(), StatusCode::OK);
        let sl_bytes = res_sl.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(sess.extract_slot(&sl_bytes).unwrap(), slot_ct);

        // Evict session key
        let res = app.clone().oneshot(Request::builder().method("DELETE").uri("/v1/pir/sessions/sess-1").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        assert_eq!(store.meta().cached_sessions, 0);

        // Wipe slot and verify old key can no longer decrypt
        let res = app.clone().oneshot(Request::builder().method("DELETE").uri(format!("/v1/pir/slots/{target_idx}")).body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        store.rebuild_snapshot(None).unwrap();
        let sl_q2 = sess.build_stateless_query(2048, target_idx as u64).unwrap();
        let res2 = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pir/query").body(Body::from(sl_q2)).unwrap()).await.unwrap();
        let wiped = sess.extract_slot(&res2.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert!(decrypt_slot(&profile_key, target_idx as u32, &wiped).is_err());
    }

    #[tokio::test]
    async fn malformed_and_oversized_requests_rejected_cleanly() {
        let store = Arc::new(SlotStore::new(2048, DEFAULT_BOARD_THRESHOLD, DEFAULT_SLOT_TTL_SECS).unwrap());
        let app = http::build_router(store);
        let res = app.clone().oneshot(Request::builder().method("PUT").uri("/v1/pir/slots/1").body(Body::from(vec![1u8; 16])).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pir/query").body(Body::from(vec![0xffu8; 64])).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let res = app.clone().oneshot(Request::builder().method("POST").uri("/v1/pir/query").body(Body::from(vec![0u8; MAX_QUERY_BYTES + 1024])).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let res = app.clone().oneshot(Request::builder().method("GET").uri("/v1/pir/board").body(Body::empty()).unwrap()).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let board = res.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(board.len(), 2048 * SLOT_BYTES);
    }

    #[test]
    fn inactive_slots_expire_after_ttl() {
        let store = SlotStore::new(2048, DEFAULT_BOARD_THRESHOLD, 60).unwrap();
        let key = [7u8; 32];
        let ct = encrypt_slot(&key, 5, StatusPayload { online: true, last_active_bucket_unix_s: 1000 }).unwrap();
        store.write_slot(5, &ct, Some(1000)).unwrap();
        store.rebuild_snapshot(Some(1030)).unwrap();
        assert_eq!(store.meta().active_slots, 1);
        store.rebuild_snapshot(Some(1100)).unwrap();
        assert_eq!(store.meta().active_slots, 0);
        let board = store.current_view().raw_board.clone().unwrap();
        assert!(decrypt_slot(&key, 5, &board[5 * SLOT_BYTES..6 * SLOT_BYTES]).is_err());
    }
}

