// The probe runtime placed in front of the instrumented definition. It is valid
// C99 and C++ for GCC, Clang and MSVC, and never writes to stdout or stderr.
const RUNTIME = String.raw`
#include <errno.h>
#include <locale.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#if defined(_MSC_VER)
#include <intrin.h>
#pragma warning(disable : 4722 4996)
#endif
#if defined(__GNUC__)
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wformat"
#endif
#define FA_SAFE 9007199254740991LL
#define FA_INPUT_LIMIT ((size_t)2 * 1024 * 1024)
#define FA_TOTAL_LIMIT ((size_t)8 * 1024 * 1024)

typedef struct { char *data; size_t len, cap, max; int bad; } fa_buf;
static long fa_busy;
static int fa_records = -1, fa_attempts;
static size_t fa_bytes;

/* Nested and concurrent calls find the probe busy and run unrecorded. */
static int fa_lock(void) {
#if defined(_MSC_VER)
    return _InterlockedExchange(&fa_busy, 1) == 0;
#else
    return __sync_lock_test_and_set(&fa_busy, 1) == 0;
#endif
}
static void fa_unlock(void) {
#if defined(_MSC_VER)
    _InterlockedExchange(&fa_busy, 0);
#else
    __sync_lock_release(&fa_busy);
#endif
}
#ifdef __cplusplus
struct fa_guard { ~fa_guard() { fa_unlock(); } };
/* exit() skips local destructors, so this only runs if a replayed call throws. */
struct fa_abort { ~fa_abort() { exit(70); } };
#endif

static FILE *fa_open(int input) {
#if defined(_WIN32)
    const wchar_t *path = _wgetenv(input ? L"FAST_ANYTHING_INPUT" : L"FAST_ANYTHING_OUTPUT");
    return path ? _wfopen(path, input ? L"rb" : L"ab+") : NULL;
#else
    const char *path = getenv(input ? "FAST_ANYTHING_INPUT" : "FAST_ANYTHING_OUTPUT");
    return path ? fopen(path, input ? "rb" : "ab+") : NULL;
#endif
}

static fa_buf fa_new(size_t max) {
    fa_buf b;
    memset(&b, 0, sizeof b);
    b.max = max;
    return b;
}
static void fa_add(fa_buf *b, const char *data, size_t size) {
    if (b->bad || size > b->max - b->len) { b->bad = 1; return; }
    if (b->len + size + 1 > b->cap) {
        size_t cap = (b->len + size) * 2 + 64;
        char *grown = (char *)realloc(b->data, cap);
        if (!grown) { b->bad = 1; return; }
        b->data = grown;
        b->cap = cap;
    }
    memcpy(b->data + b->len, data, size);
    b->len += size;
    b->data[b->len] = 0;
}
static void fa_raw(fa_buf *b, const char *text) { fa_add(b, text, strlen(text)); }

/* mode 0: exact number or skip; 1: always a string; 2: a string only when unsafe */
static void fa_number(fa_buf *b, const char *text, int unsafe, int mode) {
    int quote = mode == 1 || (mode == 2 && unsafe);
    if (mode == 0 && unsafe) b->bad = 1;
    if (quote) fa_raw(b, "\"");
    fa_raw(b, text);
    if (quote) fa_raw(b, "\"");
}
static void fa_sint(fa_buf *b, long long value, int mode) {
    char text[32];
    snprintf(text, sizeof text, "%lld", value);
    fa_number(b, text, value > FA_SAFE || value < -FA_SAFE, mode);
}
static void fa_uint(fa_buf *b, unsigned long long value, int mode) {
    char text[32];
    snprintf(text, sizeof text, "%llu", value);
    fa_number(b, text, value > (unsigned long long)FA_SAFE, mode);
}
static void fa_float(fa_buf *b, double value) {
    char text[40], *c;
    /* Every double beyond 2^53 is an integer the coordinator cannot hold exactly. */
    if (value - value != 0 || value > (double)FA_SAFE || value < -(double)FA_SAFE) { b->bad = 1; return; }
    snprintf(text, sizeof text, "%.17g", value);
    for (c = text; *c; c++) if (*c == ',') *c = '.';
    fa_raw(b, text);
}
/* Bytes that are not UTF-8 cannot be written as JSON without loss. */
static void fa_string(fa_buf *b, const char *data, size_t size) {
    size_t i = 0, k, n;
    fa_raw(b, "\"");
    while (i < size && !b->bad) {
        unsigned char c = (unsigned char)data[i], next;
        char escape[8];
        n = c < 0x80 ? 1 : c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
        if (!n || n > size - i) { b->bad = 1; break; }
        next = n > 1 ? (unsigned char)data[i + 1] : 0;
        if ((c == 0xe0 && next < 0xa0) || (c == 0xed && next > 0x9f) || (c == 0xf0 && next < 0x90) || (c == 0xf4 && next > 0x8f)) b->bad = 1;
        for (k = 1; k < n; k++) if (((unsigned char)data[i + k] & 0xc0) != 0x80) b->bad = 1;
        if (c == '"' || c == '\\') { fa_raw(b, "\\"); fa_add(b, data + i, 1); }
        else if (c < 0x20) { snprintf(escape, sizeof escape, "\\u%04x", c); fa_raw(b, escape); }
        else fa_add(b, data + i, n);
        i += n;
    }
    fa_raw(b, "\"");
}
static void fa_cstr(fa_buf *b, const char *text) {
    if (!text) b->bad = 1;
    else fa_string(b, text, strlen(text));
}

static long long fa_now(void) {
#ifdef TIME_UTC
    struct timespec t;
    timespec_get(&t, TIME_UTC);
    return (long long)t.tv_sec * 1000000000LL + (long long)t.tv_nsec;
#else
    return (long long)((double)clock() * (1e9 / CLOCKS_PER_SEC));
#endif
}

/* Limits cover the whole output file, including earlier processes of this run. */
static int fa_begin(void) {
    int saved = errno, c;
    if (!fa_lock()) return 0;
    if (fa_records < 0) {
        FILE *f = fa_open(0);
        if (!f) exit(70);
        fa_records = 0;
        fseek(f, 0, SEEK_SET);
        while ((c = getc(f)) != EOF) { fa_bytes++; fa_records += c == '\n'; }
        fclose(f);
    }
    errno = saved;
    if (fa_records >= 16 || fa_attempts >= 64) { fa_unlock(); return 0; }
    fa_attempts++;
    return 1;
}
static void fa_commit(fa_buf *b, int required) {
    int saved = errno;
    if (!b->bad && (required || fa_bytes + b->len <= FA_TOTAL_LIMIT)) {
        FILE *f = fa_open(0);
        if (!f || fwrite(b->data, 1, b->len, f) != b->len || fclose(f) != 0) exit(70);
        fa_bytes += b->len;
        fa_records++;
    } else if (required) exit(70);
    free(b->data);
    errno = saved;
}

/* Typed JSON readers. Input is only ever parsed as data; any mismatch fails closed. */
static const char *fa_load(void) {
    FILE *f = fa_open(1);
    fa_buf b = fa_new((size_t)64 * 1024 * 1024);
    char chunk[4096];
    size_t n;
    if (!f) exit(70);
    fa_add(&b, "", 0);
    while ((n = fread(chunk, 1, sizeof chunk, f)) > 0) fa_add(&b, chunk, n);
    if (ferror(f) || b.bad) exit(70);
    fclose(f);
    return b.data;
}
static void fa_space(const char **p) { while (**p == ' ' || **p == '\t' || **p == '\r') ++*p; }
static int fa_take(const char **p, char c) {
    fa_space(p);
    if (**p != c) return 0;
    ++*p;
    return 1;
}
static void fa_expect(const char **p, char c) { if (!fa_take(p, c)) exit(70); }
/* The next member of an object must be this one: members come in declaration order. */
static void fa_key(const char **p, const char *name) {
    size_t n = strlen(name);
    fa_expect(p, '"');
    if (strncmp(*p, name, n) != 0 || (*p)[n] != '"') exit(70);
    *p += n + 1;
    fa_expect(p, ':');
}
static int fa_more(const char **p) { while (fa_take(p, '\n')) {} return **p != 0; }
static void fa_end_line(const char **p) { if (!fa_take(p, '\n') && **p) exit(70); }
static unsigned long long fa_digits(const char **p) {
    unsigned long long value = 0;
    if (**p < '0' || **p > '9' || (**p == '0' && (*p)[1] >= '0' && (*p)[1] <= '9')) exit(70);
    while (**p >= '0' && **p <= '9') {
        value = value * 10 + (unsigned)(*(*p)++ - '0');
        if (value > (unsigned long long)FA_SAFE) exit(70);
    }
    if (**p == '.' || **p == 'e' || **p == 'E') exit(70);
    return value;
}
/* Generated cases may spell zero as -0. */
static unsigned long long fa_read_uint(const char **p) {
    int minus = fa_take(p, '-');
    unsigned long long value = fa_digits(p);
    if (minus && value) exit(70);
    return value;
}
static long long fa_read_sint(const char **p) {
    int minus = fa_take(p, '-');
    long long value = (long long)fa_digits(p);
    return minus ? -value : value;
}
static double fa_read_float(const char **p) {
    char text[64], *end, point = *localeconv()->decimal_point;
    size_t n = 0;
    double value;
    fa_space(p);
    while (**p && strchr("+-.eE0123456789", **p)) {
        if (n + 1 >= sizeof text) exit(70);
        text[n++] = **p == '.' ? point : **p;
        ++*p;
    }
    text[n] = 0;
    value = strtod(text, &end);
    if (!n || *end || value - value != 0) exit(70);
    return value;
}
static int fa_read_bool(const char **p) {
    fa_space(p);
    if (!strncmp(*p, "true", 4)) { *p += 4; return 1; }
    if (!strncmp(*p, "false", 5)) { *p += 5; return 0; }
    exit(70);
    return 0;
}
static unsigned fa_hex(const char **p) {
    unsigned value = 0;
    int i;
    for (i = 0; i < 4; i++) {
        char c = *(*p)++;
        value = value * 16 + (c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : (exit(70), 0));
    }
    return value;
}
static void fa_code(fa_buf *b, unsigned code) {
    char out[4];
    int n = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4, i;
    for (i = n - 1; i > 0; i--, code >>= 6) out[i] = (char)(0x80 | (code & 63));
    out[0] = (char)(n == 1 ? code : ((0xf00 >> n) & 0xff) | code);
    fa_add(b, out, (size_t)n);
}
static char *fa_read_string(const char **p, size_t *size) {
    fa_buf b = fa_new(FA_TOTAL_LIMIT);
    fa_expect(p, '"');
    fa_add(&b, "", 0);
    while (**p != '"') {
        char c = *(*p)++;
        if ((unsigned char)c < 0x20) exit(70);
        if (c == '\\') {
            const char *from = "\"\\/bfnrt", *to = "\"\\/\b\f\n\r\t", *at;
            char e = *(*p)++;
            if (e == 'u') {
                unsigned code = fa_hex(p), low;
                if (code >= 0xd800 && code <= 0xdbff) {
                    if ((*p)[0] != '\\' || (*p)[1] != 'u') exit(70);
                    *p += 2;
                    low = fa_hex(p);
                    if (low < 0xdc00 || low > 0xdfff) exit(70);
                    code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                } else if (code >= 0xdc00 && code <= 0xdfff) exit(70);
                fa_code(&b, code);
                continue;
            }
            at = e ? strchr(from, e) : NULL;
            if (!at) exit(70);
            c = to[at - from];
        }
        fa_add(&b, &c, 1);
    }
    ++*p;
    if (b.bad) exit(70);
    *size = b.len;
    return b.data;
}
static char *fa_read_cstr(const char **p) {
    size_t n;
    char *text = fa_read_string(p, &n);
    if (strlen(text) != n) exit(70);
    return text;
}
`;

export const runtime = (cpp: boolean): string =>
  cpp ? `#include <array>\n#include <string>\n#include <vector>${RUNTIME}` : RUNTIME;
