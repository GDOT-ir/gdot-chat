/* Host test harness for common/gdot_argon2id.c. Run via run.sh (builds into a temp dir). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static int failures = 0;
static size_t tracked_size = 0;
static void *tracked_ptr = NULL;
static int tracked_freed_zeroed = 0;

static void *test_malloc(size_t n) {
  void *p = malloc(n);
  tracked_ptr = p;
  tracked_size = n;
  tracked_freed_zeroed = 0;
  return p;
}

static void test_free(void *p) {
  if (p != NULL && p == tracked_ptr) {
    const unsigned char *b = (const unsigned char *)p;
    int zero = 1;
    for (size_t i = 0; i < tracked_size; i++)
      if (b[i] != 0) { zero = 0; break; }
    tracked_freed_zeroed = zero;
    tracked_ptr = NULL;
  }
  free(p);
}

#define malloc test_malloc
#define free test_free
#include "../common/gdot_argon2id.c"
#undef malloc
#undef free

static void check(int ok, const char *what) {
  printf("%s %s\n", ok ? "ok  " : "FAIL", what);
  if (!ok) failures++;
}

static void expect_hex(const uint8_t *got, size_t n, const char *hex, const char *what) {
  char buf[512];
  for (size_t i = 0; i < n; i++) snprintf(buf + 2 * i, 3, "%02x", got[i]);
  buf[2 * n] = 0;
  check(strcmp(buf, hex) == 0, what);
  if (strcmp(buf, hex) != 0) printf("     got %s\n", buf);
}

int main(void) {
  uint8_t out[128];

  /* RFC 7693 BLAKE2b-512("abc"). */
  b2_hash(out, 64, (const uint8_t *)"abc", 3);
  expect_hex(out, 64,
             "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d1"
             "7d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
             "RFC 7693 BLAKE2b-512");

  /* RFC 9106 section 5.3 Argon2id. */
  uint8_t pw[32], s16[16], k8[8], ad12[12];
  memset(pw, 1, sizeof pw);
  memset(s16, 2, sizeof s16);
  memset(k8, 3, sizeof k8);
  memset(ad12, 4, sizeof ad12);
  check(gdot_argon2id(pw, 32, s16, 16, k8, 8, ad12, 12, 32, 3, 4, out, 32) == 0, "RFC 9106 call");
  expect_hex(out, 32, "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659",
             "RFC 9106 Argon2id vector");
  check(tracked_freed_zeroed, "working memory zeroized before free");

  const uint8_t *pin = (const uint8_t *)"12345678";
  uint8_t salt[16];
  for (int i = 0; i < 16; i++) salt[i] = (uint8_t)(i + 1);

  gdot_argon2id((const uint8_t *)"password", 8, (const uint8_t *)"somesalt", 8, NULL, 0, NULL, 0,
                32, 3, 4, out, 32);
  expect_hex(out, 32, "bb0cc80a3e671149526915418c6eefe761bb19d5d2d567a017703e0cea6ab05c",
             "4-lane vector");

  /* Multiple address blocks per segment and long H' outputs (vectors from @noble/hashes). */
  gdot_argon2id(pin, 8, salt, 16, NULL, 0, NULL, 0, 1100, 2, 2, out, 100);
  expect_hex(out, 100,
             "b238f21cf5178fb891a71214083bcd9cc6a3135633b290ffa4e4f1cbcec8a30610bff24e721fa4fc89af82d2f6874b2fea718bf33e5ccac681309720c6a4186a2bd8f951b1961667a6dac43d30272aba16ecd64bd50dfe938c72809ead70c97bbe6c5091",
             "multi-address-block / 100-byte output");
  uint8_t longpw[200];
  memset(longpw, 7, sizeof longpw);
  gdot_argon2id(longpw, 200, salt, 16, NULL, 0, NULL, 0, 600, 2, 1, out, 96);
  expect_hex(out, 96,
             "8c561c703b8f0400207640bdccaf86829108f3e60991bda87f11740a0126518d0c3430060b1c3e1ca01ecdca7c501267959791b2079e29b5cdc15c3ea08825da14696326c464d3f137d4e9ffbe41bc2ec316d6c265d1c3ab9a02b413aa66a4c0",
             "long password / 96-byte output");

  check(gdot_argon2id(pin, 8, salt, 16, NULL, 0, NULL, 0, 32, 0, 1, out, 32) == GDOT_ARGON2ID_ERR_PARAMS, "rejects 0 passes");
  check(gdot_argon2id(pin, 8, salt, 16, NULL, 0, NULL, 0, 32, 1, 0, out, 32) == GDOT_ARGON2ID_ERR_PARAMS, "rejects 0 lanes");
  check(gdot_argon2id(pin, 8, salt, 16, NULL, 0, NULL, 0, 7, 1, 1, out, 32) == GDOT_ARGON2ID_ERR_PARAMS, "rejects tiny memory");
  check(gdot_argon2id(pin, 8, salt, 16, NULL, 0, NULL, 0, 0xFFFFFFFFu, 1, 1, out, 32) == GDOT_ARGON2ID_ERR_PARAMS, "rejects huge memory");
  check(gdot_argon2id(pin, 8, salt, 4, NULL, 0, NULL, 0, 32, 1, 1, out, 32) == GDOT_ARGON2ID_ERR_PARAMS, "rejects short salt");
  check(gdot_argon2id(NULL, 8, salt, 16, NULL, 0, NULL, 0, 32, 1, 1, out, 32) == GDOT_ARGON2ID_ERR_PARAMS, "rejects NULL password");

  if (getenv("GDOT_SKIP_LARGE") == NULL) {
    clock_t t0 = clock();
    gdot_argon2id(pin, 8, salt, 16, NULL, 0, NULL, 0, 32768, 3, 1, out, 32);
    printf("TIME C argon2id 32MiB t=3: %ldms\n", (long)((clock() - t0) * 1000 / CLOCKS_PER_SEC));
    expect_hex(out, 32, "6cd7bfc66724328e03d8dd61060d34c9473e96889cad9070666ff956266d560b", "32 MiB vector");
    t0 = clock();
    gdot_argon2id(pin, 8, salt, 16, NULL, 0, NULL, 0, 65536, 3, 1, out, 32);
    printf("TIME C argon2id 64MiB t=3: %ldms\n", (long)((clock() - t0) * 1000 / CLOCKS_PER_SEC));
    expect_hex(out, 32, "ee67d88afb25ce546f2a0b39b9c508c6fdc7be85ef5b438627cf018e70e12b63", "64 MiB vector");
  }

  if (failures) return 1;
  printf("ALL OK\n");
  return 0;
}
