use std::sync::Arc;
use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{header, StatusCode},
    response::IntoResponse,
    routing::{get, post, put},
    Json, Router,
};
use gdot_pir_core::protocol::{MAX_QUERY_BYTES, MAX_Y_BODY_BYTES};
use serde::Serialize;
use crate::store::SlotStore;

#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
    mode: String,
    packing: &'static str,
    num_slots: u64,
    active_slots: u64,
    cached_sessions: usize,
    snapshot_epoch: u64,
}

#[derive(Serialize)]
struct RebuildResponse { snapshot_epoch: u64 }

pub fn build_router(store: Arc<SlotStore>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/v1/pir/meta", get(meta))
        .route("/v1/pir/slots/:index", put(put_slot).delete(delete_slot))
        .route("/v1/pir/sessions/:session_id", put(put_session_key).delete(delete_session_key).layer(DefaultBodyLimit::max(MAX_Y_BODY_BYTES)))
        .route("/v1/pir/query", post(handle_stateless_query).layer(DefaultBodyLimit::max(MAX_QUERY_BYTES)))
        .route("/v1/pir/query/:session_id", post(handle_registered_query).layer(DefaultBodyLimit::max(MAX_QUERY_BYTES)))
        .route("/v1/pir/board", get(get_board))
        .route("/v1/pir/rebuild", post(trigger_rebuild))
        .with_state(store)
}

async fn healthz(State(store): State<Arc<SlotStore>>) -> impl IntoResponse {
    let m = store.meta();
    Json(HealthResponse { status: "ok", mode: m.mode, packing: m.packing, num_slots: m.num_slots, active_slots: m.active_slots, cached_sessions: m.cached_sessions, snapshot_epoch: m.snapshot_epoch })
}

async fn meta(State(store): State<Arc<SlotStore>>) -> impl IntoResponse { Json(store.meta()) }

async fn put_slot(State(store): State<Arc<SlotStore>>, Path(index): Path<usize>, body: Bytes) -> impl IntoResponse {
    match store.write_slot(index, &body, None) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    }
}

async fn delete_slot(State(store): State<Arc<SlotStore>>, Path(index): Path<usize>) -> impl IntoResponse {
    match store.wipe_slot(index) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    }
}

async fn put_session_key(State(store): State<Arc<SlotStore>>, Path(session_id): Path<String>, body: Bytes) -> impl IntoResponse {
    let res = tokio::task::spawn_blocking(move || store.register_session_key(session_id, &body)).await;
    match res {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "session worker failed").into_response(),
    }
}

async fn delete_session_key(State(store): State<Arc<SlotStore>>, Path(session_id): Path<String>) -> impl IntoResponse {
    store.evict_session_key(&session_id);
    StatusCode::NO_CONTENT
}

async fn handle_registered_query(State(store): State<Arc<SlotStore>>, Path(session_id): Path<String>, body: Bytes) -> impl IntoResponse {
    let Some(y_body) = store.get_session_key(&session_id) else {
        return (StatusCode::NOT_FOUND, "session packing key not registered or expired").into_response();
    };
    let view = store.current_view();
    let global = Arc::clone(&store.global);
    let result = tokio::task::spawn_blocking(move || view.snapshot.answer_registered_query(&global, &y_body, &body)).await;
    match result {
        Ok(Ok(resp_bytes)) => (StatusCode::OK, [(header::CONTENT_TYPE, "application/octet-stream")], resp_bytes).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "pir worker failed").into_response(),
    }
}

async fn handle_stateless_query(State(store): State<Arc<SlotStore>>, body: Bytes) -> impl IntoResponse {
    let view = store.current_view();
    let global = Arc::clone(&store.global);
    let result = tokio::task::spawn_blocking(move || view.snapshot.answer_stateless_query(&global, &body)).await;
    match result {
        Ok(Ok(resp_bytes)) => (StatusCode::OK, [(header::CONTENT_TYPE, "application/octet-stream")], resp_bytes).into_response(),
        Ok(Err(e)) => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "pir worker failed").into_response(),
    }
}

async fn get_board(State(store): State<Arc<SlotStore>>) -> impl IntoResponse {
    let view = store.current_view();
    match &view.raw_board {
        Some(board) => (StatusCode::OK, [(header::CONTENT_TYPE, "application/octet-stream")], board.clone()).into_response(),
        None => (StatusCode::CONFLICT, "full board disabled at this server size; use /v1/pir/query").into_response(),
    }
}

async fn trigger_rebuild(State(store): State<Arc<SlotStore>>) -> impl IntoResponse {
    let res = tokio::task::spawn_blocking(move || store.rebuild_snapshot(None)).await;
    match res {
        Ok(Ok(epoch)) => (StatusCode::OK, Json(RebuildResponse { snapshot_epoch: epoch })).into_response(),
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "rebuild worker failed").into_response(),
    }
}
