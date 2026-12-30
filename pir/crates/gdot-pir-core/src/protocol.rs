use inspire::inspiring::{
    generate_rotations, packing_offline, packing_online, ClientPackingKeys, OfflinePackingKeys,
    PackParams,
};
use inspire::math::{GaussianSampler, NttContext, Poly};
use inspire::params::{InspireParams, SecurityLevel, ShardConfig};
use inspire::pir::{encode_database, inverse_monomial, EncodedDatabase, ServerResponse};
use inspire::rgsw::{external_product, GadgetVector, SeededRgswCiphertext};
use inspire::rlwe::{RlweCiphertext, RlweSecretKey};
use rand::RngCore;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::slot::SLOT_BYTES;

/// Single 56-bit NTT-friendly prime q ≡ 1 (mod 4096), matching secure_128_d2048()'s
/// 55.9-bit modulus for 128-bit classical RLWE security at d=2048, sigma=6.4.
pub const PIR_MODULUS_Q: u64 = 72_057_594_037_641_217;
pub const PIR_RING_DIM: usize = 2048;
pub const PIR_NUM_COLUMNS: usize = SLOT_BYTES / 2; // 16 columns of 16 bits
pub const MAX_QUERY_BYTES: usize = 512 * 1024;
pub const MAX_Y_BODY_BYTES: usize = 128 * 1024;

#[derive(Debug, Error)]
pub enum PirError {
    #[error("inspire error: {0}")]
    Inspire(String),
    #[error("serialization error: {0}")]
    Codec(String),
    #[error("slot index {index} out of range for {num_slots} slots")]
    IndexOutOfRange { index: u64, num_slots: u64 },
    #[error("query size {0} exceeds maximum {MAX_QUERY_BYTES} bytes")]
    QueryTooLarge(usize),
    #[error("invalid y_body packing key: {0}")]
    InvalidPackingKey(String),
}

/// 128-bit RLWE parameters for Option C2+ (single 56-bit NTT prime, d=2048, p=65537, sigma=6.4).
pub fn default_params() -> InspireParams {
    InspireParams {
        ring_dim: PIR_RING_DIM,
        q: PIR_MODULUS_Q,
        crt_moduli: vec![PIR_MODULUS_Q],
        p: 65537,
        sigma: 6.4,
        gadget_base: 1 << 19,
        gadget_len: 3,
        security_level: SecurityLevel::Bits128,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PirPublicConfig {
    pub num_slots: u64,
    pub entry_size: usize,
    pub ring_dim: usize,
    pub shard_size_bytes: u64,
    pub num_shards: u32,
    pub snapshot_epoch: u64,
    pub w_seed_hex: String,
}

/// Wire format for Registered-mode query (home server already caches user's session y_body).
#[derive(Serialize, Deserialize)]
struct RegisteredQueryWire {
    shard_id: u32,
    rgsw: SeededRgswCiphertext,
}

/// Wire format for Stateless-mode query (federated server receives y_body inline).
#[derive(Serialize, Deserialize)]
struct StatelessQueryWire {
    shard_id: u32,
    rgsw: SeededRgswCiphertext,
    y_body: Vec<Poly>,
}

/// Global server-side cache built ONCE at sidecar startup and shared across all users (0 bytes/user).
pub struct ServerGlobalCache {
    pub params: InspireParams,
    pub ctx: NttContext,
    pub pack_params: PackParams,
    pub offline_keys: OfflinePackingKeys,
    pub w_seed: [u8; 32],
}

impl ServerGlobalCache {
    pub fn new_random() -> Self {
        let mut w_seed = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut w_seed);
        Self::new_with_seed(w_seed)
    }

    pub fn new_with_seed(w_seed: [u8; 32]) -> Self {
        let params = default_params();
        let ctx = params.ntt_context();
        let pack_params = PackParams::new(&params, PIR_NUM_COLUMNS);
        let offline_keys = OfflinePackingKeys::generate(&pack_params, w_seed);
        Self { params, ctx, pack_params, offline_keys, w_seed }
    }

    pub fn w_seed_hex(&self) -> String {
        hex::encode(self.w_seed)
    }
}

/// Validate and deserialize a client's 54 KB `y_body` packing key.
pub fn decode_y_body(bytes: &[u8]) -> Result<Vec<Poly>, PirError> {
    if bytes.is_empty() || bytes.len() > MAX_Y_BODY_BYTES {
        return Err(PirError::InvalidPackingKey(format!("y_body length {} out of bounds", bytes.len())));
    }
    let y_body: Vec<Poly> = rmp_serde::from_slice(bytes).map_err(|e| PirError::Codec(e.to_string()))?;
    let params = default_params();
    if y_body.len() != params.gadget_len {
        return Err(PirError::InvalidPackingKey(format!("expected {} polynomials, got {}", params.gadget_len, y_body.len())));
    }
    for poly in &y_body {
        if poly.dimension() != params.ring_dim || poly.modulus() != params.q {
            return Err(PirError::InvalidPackingKey("y_body polynomial dimension/modulus mismatch".into()));
        }
    }
    Ok(y_body)
}

/// Immutable PIR database snapshot served by gdot-pir-server.
pub struct PirSnapshot {
    pub epoch: u64,
    pub num_slots: u64,
    pub encoded_db: EncodedDatabase,
}

impl PirSnapshot {
    pub fn build(raw_slots: &[u8], epoch: u64, global: &ServerGlobalCache) -> Result<Self, PirError> {
        if raw_slots.is_empty() || raw_slots.len() % SLOT_BYTES != 0 {
            return Err(PirError::Inspire(format!("raw_slots length {} must be a positive multiple of {SLOT_BYTES}", raw_slots.len())));
        }
        let num_slots = (raw_slots.len() / SLOT_BYTES) as u64;
        let shard_config = ShardConfig {
            shard_size_bytes: (global.params.ring_dim * SLOT_BYTES) as u64,
            entry_size_bytes: SLOT_BYTES,
            total_entries: num_slots,
        };
        let shards = encode_database(raw_slots, SLOT_BYTES, &global.params, &shard_config);
        let encoded_db = EncodedDatabase { shards, config: shard_config };
        Ok(Self { epoch, num_slots, encoded_db })
    }

    pub fn public_config(&self, global: &ServerGlobalCache) -> PirPublicConfig {
        PirPublicConfig {
            num_slots: self.num_slots,
            entry_size: SLOT_BYTES,
            ring_dim: global.params.ring_dim,
            shard_size_bytes: self.encoded_db.config.shard_size_bytes,
            num_shards: self.encoded_db.shards.len() as u32,
            snapshot_epoch: self.epoch,
            w_seed_hex: global.w_seed_hex(),
        }
    }

    fn answer_inner(&self, global: &ServerGlobalCache, shard_id: u32, rgsw: &SeededRgswCiphertext, y_body: &[Poly]) -> Result<Vec<u8>, PirError> {
        if (shard_id as usize) >= self.encoded_db.shards.len() {
            return Err(PirError::IndexOutOfRange { index: shard_id as u64, num_slots: self.num_slots });
        }
        let expanded_rgsw = rgsw.expand();
        let shard = &self.encoded_db.shards[shard_id as usize];
        let delta = global.params.delta();
        let col_cts: Vec<RlweCiphertext> = shard
            .polynomials
            .par_iter()
            .map(|db_poly| {
                let rlwe_db = RlweCiphertext::trivial_encrypt(db_poly, delta, &global.params);
                external_product(&rlwe_db, &expanded_rgsw, &global.ctx)
            })
            .collect();

        let a_ct_tilde: Vec<Poly> = col_cts.iter().map(|ct| ct.a.clone()).collect();
        let mut b_coeffs = vec![0u64; global.params.ring_dim];
        for (i, ct) in col_cts.iter().enumerate() {
            if i < b_coeffs.len() {
                b_coeffs[i] = ct.b.coeff(0);
            }
        }
        let b_poly = Poly::from_coeffs_moduli(b_coeffs, global.params.moduli());
        let precomp = packing_offline(&global.pack_params, &global.offline_keys, &a_ct_tilde, &global.ctx);
        let y_all = generate_rotations(&global.pack_params, y_body);
        let packed = packing_online(&precomp, &y_all, &b_poly, &global.ctx);
        let resp = ServerResponse { ciphertext: packed, column_ciphertexts: vec![] };
        resp.to_binary().map_err(|e| PirError::Codec(e.to_string()))
    }

    /// Answer a Registered-mode query using the server's cached per-session `y_body` (48 KB/user).
    pub fn answer_registered_query(&self, global: &ServerGlobalCache, y_body: &[Poly], query_bytes: &[u8]) -> Result<Vec<u8>, PirError> {
        if query_bytes.len() > MAX_QUERY_BYTES {
            return Err(PirError::QueryTooLarge(query_bytes.len()));
        }
        let wire: RegisteredQueryWire = rmp_serde::from_slice(query_bytes).map_err(|e| PirError::Codec(e.to_string()))?;
        self.answer_inner(global, wire.shard_id, &wire.rgsw, y_body)
    }

    /// Answer a Stateless-mode query containing `y_body` inline (used by federation; 0 B/user RAM).
    pub fn answer_stateless_query(&self, global: &ServerGlobalCache, query_bytes: &[u8]) -> Result<Vec<u8>, PirError> {
        if query_bytes.len() > MAX_QUERY_BYTES {
            return Err(PirError::QueryTooLarge(query_bytes.len()));
        }
        let wire: StatelessQueryWire = rmp_serde::from_slice(query_bytes).map_err(|e| PirError::Codec(e.to_string()))?;
        if wire.y_body.len() != global.params.gadget_len {
            return Err(PirError::InvalidPackingKey("invalid inline y_body length".into()));
        }
        self.answer_inner(global, wire.shard_id, &wire.rgsw, &wire.y_body)
    }
}

/// Ephemeral per-session client PIR state (built ONCE per app session on a background thread).
/// `client_sk` is never serialized or persisted and is rotated on every new app session.
pub struct PirClientSession {
    params: InspireParams,
    ctx: NttContext,
    client_sk: RlweSecretKey,
    y_body: Vec<Poly>,
    gadget: GadgetVector,
}

impl PirClientSession {
    pub fn create(w_seed: [u8; 32]) -> Result<Self, PirError> {
        let params = default_params();
        let ctx = params.ntt_context();
        let pack_params = PackParams::new(&params, PIR_NUM_COLUMNS);
        let mut sampler = GaussianSampler::new(params.sigma);
        let client_sk = RlweSecretKey::generate(&params, &mut sampler);
        let cpk = ClientPackingKeys::generate(&client_sk, &pack_params, w_seed, &mut sampler);
        let gadget = GadgetVector::new(params.gadget_base, params.gadget_len, params.q);
        Ok(Self { params, ctx, client_sk, y_body: cpk.y_body, gadget })
    }

    pub fn y_body_bytes(&self) -> Result<Vec<u8>, PirError> {
        rmp_serde::to_vec(&self.y_body).map_err(|e| PirError::Codec(e.to_string()))
    }

    fn encrypt_index(&self, num_slots: u64, slot_index: u64) -> Result<(u32, SeededRgswCiphertext), PirError> {
        if slot_index >= num_slots {
            return Err(PirError::IndexOutOfRange { index: slot_index, num_slots });
        }
        let shard_config = ShardConfig {
            shard_size_bytes: (self.params.ring_dim * SLOT_BYTES) as u64,
            entry_size_bytes: SLOT_BYTES,
            total_entries: num_slots,
        };
        let (shard_id, local_index) = shard_config.index_to_shard(slot_index);
        let inv_mono = inverse_monomial(local_index as usize, self.params.ring_dim, self.params.q, self.params.moduli());
        let mut sampler = GaussianSampler::new(self.params.sigma);
        let rgsw = SeededRgswCiphertext::encrypt(&self.client_sk, &inv_mono, &self.gadget, &mut sampler, &self.ctx);
        Ok((shard_id, rgsw))
    }

    /// Build a Registered-mode query (~108.5 KB) for the home server.
    pub fn build_registered_query(&self, num_slots: u64, slot_index: u64) -> Result<Vec<u8>, PirError> {
        let (shard_id, rgsw) = self.encrypt_index(num_slots, slot_index)?;
        rmp_serde::to_vec(&RegisteredQueryWire { shard_id, rgsw }).map_err(|e| PirError::Codec(e.to_string()))
    }

    /// Build a Stateless-mode query (~162.6 KB, includes y_body) for federated remote servers.
    pub fn build_stateless_query(&self, num_slots: u64, slot_index: u64) -> Result<Vec<u8>, PirError> {
        let (shard_id, rgsw) = self.encrypt_index(num_slots, slot_index)?;
        rmp_serde::to_vec(&StatelessQueryWire { shard_id, rgsw, y_body: self.y_body.clone() })
            .map_err(|e| PirError::Codec(e.to_string()))
    }

    /// Decrypt a 32.1 KB packed InspiRING response into the exact 32-byte encrypted slot (~0.05 ms).
    pub fn extract_slot(&self, response_bytes: &[u8]) -> Result<[u8; SLOT_BYTES], PirError> {
        let resp = ServerResponse::from_binary(response_bytes).map_err(|e| PirError::Codec(e.to_string()))?;
        let delta = self.params.delta();
        let decrypted = resp.ciphertext.decrypt(&self.client_sk, delta, self.params.p, &self.ctx);
        let mut out = [0u8; SLOT_BYTES];
        for col in 0..PIR_NUM_COLUMNS {
            let val = (decrypted.coeff(col) as u16).to_le_bytes();
            out[col * 2] = val[0];
            out[col * 2 + 1] = val[1];
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::slot::{decrypt_slot, encrypt_slot, StatusPayload, FIXED_TEST_PROFILE_KEY};

    #[test]
    fn c2plus_registered_and_stateless_roundtrip() {
        let global = ServerGlobalCache::new_with_seed([0x42u8; 32]);
        let num_slots = 4096usize;
        let mut raw = vec![0u8; num_slots * SLOT_BYTES];
        rand::thread_rng().fill_bytes(&mut raw);
        let target = 2501u32;
        let payload = StatusPayload { online: true, last_active_bucket_unix_s: 1_767_100_500 };
        let ct = encrypt_slot(&FIXED_TEST_PROFILE_KEY, target, payload).unwrap();
        raw[target as usize * SLOT_BYTES..(target as usize + 1) * SLOT_BYTES].copy_from_slice(&ct);
        let snap = PirSnapshot::build(&raw, 1, &global).unwrap();

        let session = PirClientSession::create(global.w_seed).unwrap();
        let y_body_bytes = session.y_body_bytes().unwrap();
        let y_body = decode_y_body(&y_body_bytes).unwrap();

        // Registered mode
        let reg_q = session.build_registered_query(num_slots as u64, target as u64).unwrap();
        let reg_r = snap.answer_registered_query(&global, &y_body, &reg_q).unwrap();
        assert!(reg_r.len() < 36 * 1024, "packed response should be ~32.1 KB, got {}", reg_r.len());
        let got_reg = session.extract_slot(&reg_r).unwrap();
        assert_eq!(got_reg, ct);
        assert_eq!(decrypt_slot(&FIXED_TEST_PROFILE_KEY, target, &got_reg).unwrap(), payload);

        // Stateless mode (federated)
        let sl_q = session.build_stateless_query(num_slots as u64, target as u64).unwrap();
        let sl_r = snap.answer_stateless_query(&global, &sl_q).unwrap();
        let got_sl = session.extract_slot(&sl_r).unwrap();
        assert_eq!(got_sl, ct);
    }
}
