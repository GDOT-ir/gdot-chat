/*
 * Self-contained RFC 9106 Argon2id (version 0x13) with RFC 7693 BLAKE2b.
 * Lanes are filled sequentially within each slice, which yields the same output as parallel fill.
 */
#include "gdot_argon2id.h"

#include <stdlib.h>
#include <string.h>

#define BLOCK_WORDS 128
#define BLOCK_BYTES 1024
#define SYNC_POINTS 4
#define ARGON2_VERSION 0x13u
#define ARGON2_TYPE_ID 2u

typedef struct {
  uint64_t v[BLOCK_WORDS];
} block_t;

void gdot_secure_zero(void *ptr, size_t len) {
  if (ptr == NULL || len == 0) return;
  volatile uint8_t *p = (volatile uint8_t *)ptr;
  while (len > 0 && ((uintptr_t)p & 7u) != 0) {
    *p++ = 0;
    len--;
  }
  volatile uint64_t *w = (volatile uint64_t *)(volatile void *)p;
  while (len >= 8) {
    *w++ = 0;
    len -= 8;
  }
  p = (volatile uint8_t *)(volatile void *)w;
  while (len-- > 0) *p++ = 0;
}

static inline uint64_t rotr64(uint64_t x, unsigned n) { return (x >> n) | (x << (64 - n)); }

static inline uint64_t load64(const uint8_t *s) {
  uint64_t v = 0;
  for (int i = 0; i < 8; i++) v |= (uint64_t)s[i] << (8 * i);
  return v;
}

static inline void store64(uint8_t *d, uint64_t v) {
  for (int i = 0; i < 8; i++) d[i] = (uint8_t)(v >> (8 * i));
}

static inline void store32(uint8_t *d, uint32_t v) {
  for (int i = 0; i < 4; i++) d[i] = (uint8_t)(v >> (8 * i));
}

/* ---------------- BLAKE2b (unkeyed, streaming) ---------------- */

static const uint64_t B2_IV[8] = {
    0x6a09e667f3bcc908ULL, 0xbb67ae8584caa73bULL, 0x3c6ef372fe94f82bULL, 0xa54ff53a5f1d36f1ULL,
    0x510e527fade682d1ULL, 0x9b05688c2b3e6c1fULL, 0x1f83d9abfb41bd6bULL, 0x5be0cd19137e2179ULL,
};

static const uint8_t B2_SIGMA[12][16] = {
    {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15},
    {14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3},
    {11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4},
    {7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8},
    {9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13},
    {2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9},
    {12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11},
    {13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10},
    {6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5},
    {10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0},
    {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15},
    {14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3},
};

typedef struct {
  uint64_t h[8];
  uint64_t t;
  uint8_t buf[128];
  size_t buflen;
  size_t outlen;
} b2_ctx;

#define B2_G(a, b, c, d, x, y)        \
  do {                                \
    v[a] = v[a] + v[b] + (x);         \
    v[d] = rotr64(v[d] ^ v[a], 32);   \
    v[c] = v[c] + v[d];               \
    v[b] = rotr64(v[b] ^ v[c], 24);   \
    v[a] = v[a] + v[b] + (y);         \
    v[d] = rotr64(v[d] ^ v[a], 16);   \
    v[c] = v[c] + v[d];               \
    v[b] = rotr64(v[b] ^ v[c], 63);   \
  } while (0)

static void b2_compress(b2_ctx *c, int last) {
  uint64_t m[16];
  uint64_t v[16];
  for (int i = 0; i < 16; i++) m[i] = load64(c->buf + 8 * i);
  for (int i = 0; i < 8; i++) {
    v[i] = c->h[i];
    v[i + 8] = B2_IV[i];
  }
  v[12] ^= c->t;
  if (last) v[14] = ~v[14];
  for (int r = 0; r < 12; r++) {
    const uint8_t *s = B2_SIGMA[r];
    B2_G(0, 4, 8, 12, m[s[0]], m[s[1]]);
    B2_G(1, 5, 9, 13, m[s[2]], m[s[3]]);
    B2_G(2, 6, 10, 14, m[s[4]], m[s[5]]);
    B2_G(3, 7, 11, 15, m[s[6]], m[s[7]]);
    B2_G(0, 5, 10, 15, m[s[8]], m[s[9]]);
    B2_G(1, 6, 11, 12, m[s[10]], m[s[11]]);
    B2_G(2, 7, 8, 13, m[s[12]], m[s[13]]);
    B2_G(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }
  for (int i = 0; i < 8; i++) c->h[i] ^= v[i] ^ v[i + 8];
  gdot_secure_zero(m, sizeof m);
  gdot_secure_zero(v, sizeof v);
}

static void b2_init(b2_ctx *c, size_t outlen) {
  memset(c, 0, sizeof *c);
  memcpy(c->h, B2_IV, sizeof B2_IV);
  c->h[0] ^= 0x01010000ULL ^ (uint64_t)outlen;
  c->outlen = outlen;
}

static void b2_update(b2_ctx *c, const uint8_t *in, size_t len) {
  while (len > 0) {
    if (c->buflen == 128) {
      c->t += 128;
      b2_compress(c, 0);
      c->buflen = 0;
    }
    size_t n = 128 - c->buflen;
    if (n > len) n = len;
    memcpy(c->buf + c->buflen, in, n);
    c->buflen += n;
    in += n;
    len -= n;
  }
}

static void b2_update32(b2_ctx *c, uint32_t x) {
  uint8_t b[4];
  store32(b, x);
  b2_update(c, b, 4);
}

static void b2_final(b2_ctx *c, uint8_t *out) {
  uint8_t full[64];
  c->t += c->buflen;
  memset(c->buf + c->buflen, 0, 128 - c->buflen);
  b2_compress(c, 1);
  for (int i = 0; i < 8; i++) store64(full + 8 * i, c->h[i]);
  memcpy(out, full, c->outlen);
  gdot_secure_zero(full, sizeof full);
  gdot_secure_zero(c, sizeof *c);
}

static void b2_hash(uint8_t *out, size_t outlen, const uint8_t *in, size_t inlen) {
  b2_ctx c;
  b2_init(&c, outlen);
  b2_update(&c, in, inlen);
  b2_final(&c, out);
}

/* RFC 9106 section 3.3 variable-length hash H'. */
static void h_prime(uint8_t *out, size_t outlen, const uint8_t *in, size_t inlen) {
  b2_ctx c;
  b2_init(&c, outlen <= 64 ? outlen : 64);
  b2_update32(&c, (uint32_t)outlen);
  b2_update(&c, in, inlen);
  if (outlen <= 64) {
    b2_final(&c, out);
    return;
  }
  uint8_t v[64];
  uint8_t next[64];
  b2_final(&c, v);
  memcpy(out, v, 32);
  size_t pos = 32;
  while (outlen - pos > 64) {
    b2_hash(next, 64, v, 64);
    memcpy(v, next, 64);
    memcpy(out + pos, v, 32);
    pos += 32;
  }
  b2_hash(out + pos, outlen - pos, v, 64);
  gdot_secure_zero(v, sizeof v);
  gdot_secure_zero(next, sizeof next);
}

/* ---------------- Argon2 compression ---------------- */

static inline uint64_t fblamka(uint64_t x, uint64_t y) {
  const uint64_t m = 0xFFFFFFFFULL;
  return x + y + 2 * ((x & m) * (y & m));
}

#define GB(a, b, c, d)          \
  do {                          \
    a = fblamka(a, b);          \
    d = rotr64(d ^ a, 32);      \
    c = fblamka(c, d);          \
    b = rotr64(b ^ c, 24);      \
    a = fblamka(a, b);          \
    d = rotr64(d ^ a, 16);      \
    c = fblamka(c, d);          \
    b = rotr64(b ^ c, 63);      \
  } while (0)

#define PERMUTE(v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12, v13, v14, v15) \
  do {                                                                               \
    GB(v0, v4, v8, v12);                                                             \
    GB(v1, v5, v9, v13);                                                             \
    GB(v2, v6, v10, v14);                                                            \
    GB(v3, v7, v11, v15);                                                            \
    GB(v0, v5, v10, v15);                                                            \
    GB(v1, v6, v11, v12);                                                            \
    GB(v2, v7, v8, v13);                                                             \
    GB(v3, v4, v9, v14);                                                             \
  } while (0)

/* next = G(prev, ref), XORed into next when with_xor (version 0x13, later passes). */
static void fill_block(const block_t *prev, const block_t *ref, block_t *next, int with_xor,
                       block_t *r, block_t *tmp) {
  for (int i = 0; i < BLOCK_WORDS; i++) {
    r->v[i] = prev->v[i] ^ ref->v[i];
    tmp->v[i] = with_xor ? (r->v[i] ^ next->v[i]) : r->v[i];
  }
  for (int i = 0; i < 8; i++) {
    uint64_t *v = r->v + 16 * i;
    PERMUTE(v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8], v[9], v[10], v[11], v[12],
            v[13], v[14], v[15]);
  }
  for (int i = 0; i < 8; i++) {
    uint64_t *v = r->v + 2 * i;
    PERMUTE(v[0], v[1], v[16], v[17], v[32], v[33], v[48], v[49], v[64], v[65], v[80], v[81],
            v[96], v[97], v[112], v[113]);
  }
  for (int i = 0; i < BLOCK_WORDS; i++) next->v[i] = tmp->v[i] ^ r->v[i];
}

static uint32_t index_alpha(uint32_t pass, uint32_t slice, uint32_t index, uint32_t seg_len,
                            uint32_t lane_len, uint32_t j1, int same_lane) {
  uint32_t area;
  if (pass == 0) {
    if (slice == 0) area = index - 1;
    else if (same_lane) area = slice * seg_len + index - 1;
    else area = slice * seg_len - (index == 0 ? 1u : 0u);
  } else {
    if (same_lane) area = lane_len - seg_len + index - 1;
    else area = lane_len - seg_len - (index == 0 ? 1u : 0u);
  }
  uint64_t rel = ((uint64_t)j1 * (uint64_t)j1) >> 32;
  rel = (uint64_t)area - 1 - (((uint64_t)area * rel) >> 32);
  uint32_t start = (pass != 0 && slice != SYNC_POINTS - 1) ? (slice + 1) * seg_len : 0;
  return (uint32_t)(((uint64_t)start + rel) % lane_len);
}

typedef struct {
  block_t r, tmp, zero, input, addr, fin;
  uint8_t bytes[BLOCK_BYTES];
  uint8_t seed[72];
} work_t;

static void next_addresses(work_t *w) {
  w->input.v[6]++;
  fill_block(&w->zero, &w->input, &w->addr, 0, &w->r, &w->tmp);
  fill_block(&w->zero, &w->addr, &w->addr, 0, &w->r, &w->tmp);
}

static int bad_input(const uint8_t *p, size_t len) {
  return len > GDOT_ARGON2ID_MAX_INPUT_LEN || (p == NULL && len > 0);
}

int gdot_argon2id(const uint8_t *password, size_t password_len,
                  const uint8_t *salt, size_t salt_len,
                  const uint8_t *secret, size_t secret_len,
                  const uint8_t *ad, size_t ad_len,
                  uint32_t memory_kib, uint32_t passes, uint32_t lanes,
                  uint8_t *out, size_t out_len) {
  if (out == NULL || out_len < 4 || out_len > GDOT_ARGON2ID_MAX_OUT_LEN) return GDOT_ARGON2ID_ERR_PARAMS;
  if (lanes < 1 || lanes > GDOT_ARGON2ID_MAX_LANES) return GDOT_ARGON2ID_ERR_PARAMS;
  if (passes < 1 || passes > GDOT_ARGON2ID_MAX_PASSES) return GDOT_ARGON2ID_ERR_PARAMS;
  if (memory_kib < 8 * lanes || memory_kib > GDOT_ARGON2ID_MAX_MEMORY_KIB) return GDOT_ARGON2ID_ERR_PARAMS;
  if (salt_len < 8) return GDOT_ARGON2ID_ERR_PARAMS;
  if (bad_input(password, password_len) || bad_input(salt, salt_len) ||
      bad_input(secret, secret_len) || bad_input(ad, ad_len))
    return GDOT_ARGON2ID_ERR_PARAMS;

  const uint32_t seg_len = memory_kib / (lanes * SYNC_POINTS);
  const uint32_t lane_len = seg_len * SYNC_POINTS;
  const uint32_t blocks = lane_len * lanes;
  const size_t mem_bytes = (size_t)blocks * sizeof(block_t);

  block_t *mem = (block_t *)malloc(mem_bytes);
  if (mem == NULL) return GDOT_ARGON2ID_ERR_MEMORY;
  work_t *w = (work_t *)calloc(1, sizeof(work_t));
  if (w == NULL) {
    free(mem); /* nothing was written to mem yet */
    return GDOT_ARGON2ID_ERR_MEMORY;
  }

  /* H0 (RFC 9106 section 3.2). */
  b2_ctx c;
  b2_init(&c, 64);
  b2_update32(&c, lanes);
  b2_update32(&c, (uint32_t)out_len);
  b2_update32(&c, memory_kib);
  b2_update32(&c, passes);
  b2_update32(&c, ARGON2_VERSION);
  b2_update32(&c, ARGON2_TYPE_ID);
  b2_update32(&c, (uint32_t)password_len);
  b2_update(&c, password, password_len);
  b2_update32(&c, (uint32_t)salt_len);
  b2_update(&c, salt, salt_len);
  b2_update32(&c, (uint32_t)secret_len);
  b2_update(&c, secret, secret_len);
  b2_update32(&c, (uint32_t)ad_len);
  b2_update(&c, ad, ad_len);
  b2_final(&c, w->seed);

  for (uint32_t lane = 0; lane < lanes; lane++) {
    store32(w->seed + 68, lane);
    for (uint32_t i = 0; i < 2; i++) {
      store32(w->seed + 64, i);
      h_prime(w->bytes, BLOCK_BYTES, w->seed, sizeof w->seed);
      block_t *b = &mem[(size_t)lane * lane_len + i];
      for (int k = 0; k < BLOCK_WORDS; k++) b->v[k] = load64(w->bytes + 8 * k);
    }
  }

  for (uint32_t pass = 0; pass < passes; pass++) {
    for (uint32_t slice = 0; slice < SYNC_POINTS; slice++) {
      const int independent = pass == 0 && slice < SYNC_POINTS / 2;
      for (uint32_t lane = 0; lane < lanes; lane++) {
        block_t *row = mem + (size_t)lane * lane_len;
        uint32_t start = 0;
        if (independent) {
          memset(&w->input, 0, sizeof w->input);
          w->input.v[0] = pass;
          w->input.v[1] = lane;
          w->input.v[2] = slice;
          w->input.v[3] = blocks;
          w->input.v[4] = passes;
          w->input.v[5] = ARGON2_TYPE_ID;
        }
        if (pass == 0 && slice == 0) {
          start = 2;
          next_addresses(w);
        }
        for (uint32_t i = start; i < seg_len; i++) {
          const uint32_t cur = slice * seg_len + i;
          const uint32_t prev = cur == 0 ? lane_len - 1 : cur - 1;
          uint64_t rnd;
          if (independent) {
            if (i % BLOCK_WORDS == 0) next_addresses(w);
            rnd = w->addr.v[i % BLOCK_WORDS];
          } else {
            rnd = row[prev].v[0];
          }
          uint32_t ref_lane = (uint32_t)((rnd >> 32) % lanes);
          if (pass == 0 && slice == 0) ref_lane = lane;
          const uint32_t ref_idx =
              index_alpha(pass, slice, i, seg_len, lane_len, (uint32_t)rnd, ref_lane == lane);
          const block_t *ref = &mem[(size_t)ref_lane * lane_len + ref_idx];
          fill_block(&row[prev], ref, &row[cur], pass != 0, &w->r, &w->tmp);
        }
      }
    }
  }

  for (uint32_t lane = 0; lane < lanes; lane++) {
    const block_t *last = &mem[(size_t)lane * lane_len + lane_len - 1];
    for (int k = 0; k < BLOCK_WORDS; k++) w->fin.v[k] ^= last->v[k];
  }
  for (int k = 0; k < BLOCK_WORDS; k++) store64(w->bytes + 8 * k, w->fin.v[k]);
  h_prime(out, out_len, w->bytes, BLOCK_BYTES);

  gdot_secure_zero(mem, mem_bytes);
  free(mem);
  gdot_secure_zero(w, sizeof *w);
  free(w);
  return GDOT_ARGON2ID_OK;
}
