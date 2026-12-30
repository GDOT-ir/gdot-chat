use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use gdot_pir_core::protocol::{decode_y_body, PirError, PirPublicConfig, PirSnapshot, ServerGlobalCache};
use gdot_pir_core::slot::SLOT_BYTES;
use inspire::math::Poly;
use rand::RngCore;
use serde::Serialize;

pub const DEFAULT_BOARD_THRESHOLD: usize = 10_000;
pub const DEFAULT_SLOT_TTL_SECS: u64 = 7 * 24 * 60 * 60;
pub const DEFAULT_SESSION_KEY_TTL_SECS: u64 = 30 * 60;
pub const MAX_CACHED_SESSIONS: usize = 4_096;

#[derive(Debug, Clone, Serialize)]
pub struct MetaResponse {
    pub mode: String,
    pub packing: &'static str,
    pub num_slots: u64,
    pub active_slots: u64,
    pub cached_sessions: usize,
    pub entry_size: usize,
    pub ring_dim: usize,
    pub shard_size_bytes: u64,
    pub num_shards: u32,
    pub snapshot_epoch: u64,
    pub board_threshold: usize,
    pub w_seed_hex: String,
}

struct StagingBuffer {
    raw_slots: Vec<u8>,
    last_updated: Vec<u64>,
    dirty: bool,
}

struct CachedSessionKey {
    y_body: Arc<Vec<Poly>>,
    last_used_s: u64,
}

pub struct SnapshotView {
    pub snapshot: PirSnapshot,
    pub raw_board: Option<Vec<u8>>,
    pub active_slots: u64,
}

pub struct SlotStore {
    num_slots: usize,
    board_threshold: usize,
    slot_ttl_secs: u64,
    session_ttl_secs: u64,
    pub global: Arc<ServerGlobalCache>,
    staging: RwLock<StagingBuffer>,
    current: RwLock<Arc<SnapshotView>>,
    sessions: RwLock<HashMap<String, CachedSessionKey>>,
}

fn now_unix_s() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

impl SlotStore {
    pub fn new(num_slots: usize, board_threshold: usize, slot_ttl_secs: u64) -> Result<Self, PirError> {
        let global = Arc::new(ServerGlobalCache::new_random());
        let mut raw_slots = vec![0u8; num_slots * SLOT_BYTES];
        rand::thread_rng().fill_bytes(&mut raw_slots);
        let snapshot = PirSnapshot::build(&raw_slots, 1, &global)?;
        let raw_board = if num_slots < board_threshold { Some(raw_slots.clone()) } else { None };
        let view = Arc::new(SnapshotView { snapshot, raw_board, active_slots: 0 });
        Ok(Self {
            num_slots,
            board_threshold,
            slot_ttl_secs,
            session_ttl_secs: DEFAULT_SESSION_KEY_TTL_SECS,
            global,
            staging: RwLock::new(StagingBuffer { raw_slots, last_updated: vec![0u64; num_slots], dirty: false }),
            current: RwLock::new(view),
            sessions: RwLock::new(HashMap::new()),
        })
    }

    pub fn register_session_key(&self, session_id: String, y_body_bytes: &[u8]) -> Result<(), PirError> {
        if session_id.is_empty() || session_id.len() > 128 {
            return Err(PirError::InvalidPackingKey("invalid session id".into()));
        }
        let y_body = Arc::new(decode_y_body(y_body_bytes)?);
        let now = now_unix_s();
        let mut guard = self.sessions.write().expect("sessions lock");
        guard.retain(|_, v| now.saturating_sub(v.last_used_s) <= self.session_ttl_secs);
        if guard.len() >= MAX_CACHED_SESSIONS && !guard.contains_key(&session_id) {
            if let Some(oldest_key) = guard.iter().min_by_key(|(_, v)| v.last_used_s).map(|(k, _)| k.clone()) {
                guard.remove(&oldest_key);
            }
        }
        guard.insert(session_id, CachedSessionKey { y_body, last_used_s: now });
        Ok(())
    }

    pub fn get_session_key(&self, session_id: &str) -> Option<Arc<Vec<Poly>>> {
        let now = now_unix_s();
        let mut guard = self.sessions.write().expect("sessions lock");
        if let Some(entry) = guard.get_mut(session_id) {
            if now.saturating_sub(entry.last_used_s) <= self.session_ttl_secs {
                entry.last_used_s = now;
                return Some(Arc::clone(&entry.y_body));
            }
            guard.remove(session_id);
        }
        None
    }

    pub fn evict_session_key(&self, session_id: &str) {
        self.sessions.write().expect("sessions lock").remove(session_id);
    }

    pub fn write_slot(&self, index: usize, bytes: &[u8], now_override: Option<u64>) -> Result<(), PirError> {
        if index >= self.num_slots {
            return Err(PirError::IndexOutOfRange { index: index as u64, num_slots: self.num_slots as u64 });
        }
        if bytes.len() != SLOT_BYTES {
            return Err(PirError::Inspire(format!("slot must be exactly {SLOT_BYTES} bytes, got {}", bytes.len())));
        }
        let mut staging = self.staging.write().expect("staging lock");
        let start = index * SLOT_BYTES;
        staging.raw_slots[start..start + SLOT_BYTES].copy_from_slice(bytes);
        staging.last_updated[index] = now_override.unwrap_or_else(now_unix_s);
        staging.dirty = true;
        Ok(())
    }

    pub fn wipe_slot(&self, index: usize) -> Result<(), PirError> {
        if index >= self.num_slots {
            return Err(PirError::IndexOutOfRange { index: index as u64, num_slots: self.num_slots as u64 });
        }
        let mut staging = self.staging.write().expect("staging lock");
        let start = index * SLOT_BYTES;
        rand::thread_rng().fill_bytes(&mut staging.raw_slots[start..start + SLOT_BYTES]);
        staging.last_updated[index] = 0;
        staging.dirty = true;
        Ok(())
    }

    pub fn rebuild_snapshot(&self, now_override: Option<u64>) -> Result<u64, PirError> {
        let now = now_override.unwrap_or_else(now_unix_s);
        let (raw_copy, active_slots) = {
            let mut staging = self.staging.write().expect("staging lock");
            let mut active = 0u64;
            for idx in 0..self.num_slots {
                let ts = staging.last_updated[idx];
                if ts > 0 {
                    if now.saturating_sub(ts) > self.slot_ttl_secs {
                        let start = idx * SLOT_BYTES;
                        rand::thread_rng().fill_bytes(&mut staging.raw_slots[start..start + SLOT_BYTES]);
                        staging.last_updated[idx] = 0;
                    } else {
                        active += 1;
                    }
                }
            }
            staging.dirty = false;
            (staging.raw_slots.clone(), active)
        };
        // Evict expired session keys during periodic snapshot rebuild.
        self.sessions.write().expect("sessions lock").retain(|_, v| now.saturating_sub(v.last_used_s) <= self.session_ttl_secs);

        let prev_epoch = self.current.read().expect("current lock").snapshot.epoch;
        let next_epoch = prev_epoch + 1;
        let snapshot = PirSnapshot::build(&raw_copy, next_epoch, &self.global)?;
        let raw_board = if self.num_slots < self.board_threshold { Some(raw_copy) } else { None };
        let new_view = Arc::new(SnapshotView { snapshot, raw_board, active_slots });
        *self.current.write().expect("current lock") = new_view;
        Ok(next_epoch)
    }

    pub fn is_dirty(&self) -> bool { self.staging.read().expect("staging lock").dirty }
    pub fn current_view(&self) -> Arc<SnapshotView> { Arc::clone(&self.current.read().expect("current lock")) }

    pub fn meta(&self) -> MetaResponse {
        let view = self.current_view();
        let cfg: PirPublicConfig = view.snapshot.public_config(&self.global);
        let mode = if view.raw_board.is_some() { "board" } else { "pir" }.to_string();
        let cached_sessions = self.sessions.read().expect("sessions lock").len();
        MetaResponse {
            mode,
            packing: "c2plus",
            num_slots: cfg.num_slots,
            active_slots: view.active_slots,
            cached_sessions,
            entry_size: cfg.entry_size,
            ring_dim: cfg.ring_dim,
            shard_size_bytes: cfg.shard_size_bytes,
            num_shards: cfg.num_shards,
            snapshot_epoch: cfg.snapshot_epoch,
            board_threshold: self.board_threshold,
            w_seed_hex: cfg.w_seed_hex,
        }
    }
}
