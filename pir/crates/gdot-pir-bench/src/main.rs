use std::time::Instant;
use gdot_pir_core::protocol::{decode_y_body, PirClientSession, PirSnapshot, ServerGlobalCache};
use gdot_pir_core::slot::{encrypt_slot, StatusPayload, FIXED_TEST_PROFILE_KEY, SLOT_BYTES};
use rand::{Rng, RngCore};

fn main() {
    let num_slots = 1_000_000usize;
    let mut raw = vec![0u8; num_slots * SLOT_BYTES];
    rand::thread_rng().fill_bytes(&mut raw);
    let t_srv = Instant::now();
    let global = ServerGlobalCache::new_random();
    let srv_setup_ms = t_srv.elapsed().as_secs_f64() * 1000.0;
    let t_reb = Instant::now();
    let snap = PirSnapshot::build(&raw, 1, &global).expect("build");
    let rebuild_ms = t_reb.elapsed().as_secs_f64() * 1000.0;

    let t_cli = Instant::now();
    let session = PirClientSession::create(global.w_seed).expect("session");
    let y_body_bytes = session.y_body_bytes().expect("y_body");
    let cli_setup_ms = t_cli.elapsed().as_secs_f64() * 1000.0;
    let y_body = decode_y_body(&y_body_bytes).expect("decode y_body");

    println!("C2+ 1M-slot setup: server_global_ms={srv_setup_ms:.1} | rebuild_ms={rebuild_ms:.1} | client_session_ms={cli_setup_ms:.1} | y_body_kb={:.1}", y_body_bytes.len() as f64 / 1024.0);

    let mut rng = rand::thread_rng();
    for &n_contacts in &[50usize, 200usize] {
        let mut total_up = 0usize;
        let mut total_down = 0usize;
        let mut total_q_ms = 0.0f64;
        let mut total_srv_ms = 0.0f64;
        let mut total_ext_ms = 0.0f64;
        for _ in 0..n_contacts {
            let idx = rng.gen_range(0..num_slots);
            let expected = &raw[idx * SLOT_BYTES..(idx + 1) * SLOT_BYTES];
            let tq = Instant::now();
            let q = session.build_registered_query(num_slots as u64, idx as u64).unwrap();
            total_q_ms += tq.elapsed().as_secs_f64() * 1000.0;
            let tr = Instant::now();
            let r = snap.answer_registered_query(&global, &y_body, &q).unwrap();
            total_srv_ms += tr.elapsed().as_secs_f64() * 1000.0;
            let te = Instant::now();
            let got = session.extract_slot(&r).unwrap();
            total_ext_ms += te.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(got.as_slice(), expected);
            total_up += q.len();
            total_down += r.len();
        }
        let up_mb = total_up as f64 / (1024.0 * 1024.0);
        let down_mb = total_down as f64 / (1024.0 * 1024.0);
        println!("SWEEP N={n_contacts:3} contacts/min (Registered) | up={up_mb:5.2} MB/min | down={down_mb:4.2} MB/min | total={:5.2} MB/min | client_q={total_q_ms:6.1} ms/min | server_cpu={total_srv_ms:6.1} ms/min | extract={total_ext_ms:4.1} ms/min", up_mb + down_mb);
    }
    let _ = encrypt_slot(&FIXED_TEST_PROFILE_KEY, 0, StatusPayload { online: true, last_active_bucket_unix_s: 0 });
}
