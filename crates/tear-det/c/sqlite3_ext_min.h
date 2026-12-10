#ifndef TEAR_SQLITE_EXT_MIN_H
#define TEAR_SQLITE_EXT_MIN_H

#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include "tear_shm.h"

#if defined(__has_include)
#  if __has_include(<sqlite3ext.h>)
#    define TEAR_HAVE_SYSTEM_SQLITE3EXT 1
#  endif
#endif

#ifdef TEAR_HAVE_SYSTEM_SQLITE3EXT
#  include <sqlite3ext.h>
#else
/* Minimal ABI-compatible subset of SQLite 3's sqlite3_api_routines (append-only ABI). */
typedef struct sqlite3 sqlite3;
typedef struct sqlite3_context sqlite3_context;
typedef struct sqlite3_value sqlite3_value;
typedef int64_t sqlite3_int64;
typedef void (*sqlite3_destructor_type)(void *);
#define SQLITE_OK           0
#define SQLITE_UTF8         1

typedef struct sqlite3_api_routines {
    void *aggregate_context;
    void *aggregate_count;
    void *bind_blob;
    void *bind_double;
    void *bind_int;
    void *bind_int64;
    void *bind_null;
    void *bind_parameter_count;
    void *bind_parameter_index;
    void *bind_parameter_name;
    void *bind_text;
    void *bind_text16;
    void *bind_value;
    void *busy_handler;
    void *busy_timeout;
    void *changes;
    void *close;
    void *collation_needed;
    void *collation_needed16;
    void *column_blob;
    void *column_bytes;
    void *column_bytes16;
    void *column_count;
    void *column_database_name;
    void *column_database_name16;
    void *column_decltype;
    void *column_decltype16;
    void *column_double;
    void *column_int;
    void *column_int64;
    void *column_name;
    void *column_name16;
    void *column_origin_name;
    void *column_origin_name16;
    void *column_table_name;
    void *column_table_name16;
    void *column_text;
    void *column_text16;
    void *column_type;
    void *column_value;
    void *commit_hook;
    void *complete;
    void *complete16;
    void *create_collation;
    void *create_collation16;
    int (*create_function)(sqlite3 *, const char *, int, int, void *,
        void (*xFunc)(sqlite3_context *, int, sqlite3_value **),
        void (*xStep)(sqlite3_context *, int, sqlite3_value **),
        void (*xFinal)(sqlite3_context *));
    void *create_function16;
    void *create_module;
    void *data_count;
    void *db_handle;
    void *declare_vtab;
    void *enable_shared_cache;
    void *errcode;
    void *errmsg;
    void *errmsg16;
    void *exec;
    void *expired;
    void *finalize;
    void (*free)(void *);
    void *free_table;
    void *get_autocommit;
    void *get_auxdata;
    void *get_table;
    void *global_recover;
    void *interruptx;
    void *last_insert_rowid;
    void *libversion;
    void *libversion_number;
    void *(*malloc)(int);
    void *mprintf;
    void *open;
    void *open16;
    void *prepare;
    void *prepare16;
    void *profile;
    void *progress_handler;
    void *realloc;
    void *reset;
    void (*result_blob)(sqlite3_context *, const void *, int, void (*)(void *));
    void *result_double;
    void *result_error;
    void *result_error16;
    void *result_int;
    void (*result_int64)(sqlite3_context *, sqlite3_int64);
    void *result_null;
    void *result_text;
    void *result_text16;
    void *result_text16be;
    void *result_text16le;
    void *result_value;
    void *rollback_hook;
    void *set_authorizer;
    void *set_auxdata;
    void *xsnprintf;
    void *step;
    void *table_column_metadata;
    void *thread_cleanup;
    void *total_changes;
    void *trace;
    void *transfer_bindings;
    void *update_hook;
    void *user_data;
    void *value_blob;
    void *value_bytes;
    void *value_bytes16;
    void *value_double;
    int (*value_int)(sqlite3_value *);
    sqlite3_int64 (*value_int64)(sqlite3_value *);
    void *value_numeric_type;
    void *value_text;
    void *value_text16;
    void *value_text16be;
    void *value_text16le;
    void *value_type;
    void *vmprintf;
    void *overload_function;
    void *prepare_v2;
    void *prepare16_v2;
    void *clear_bindings;
    void *create_module_v2;
    void *bind_zeroblob;
    void *blob_bytes;
    void *blob_close;
    void *blob_open;
    void *blob_read;
    void *blob_write;
    void *create_collation_v2;
    void *file_control;
    void *memory_highwater;
    void *memory_used;
    void *mutex_alloc;
    void *mutex_enter;
    void *mutex_free;
    void *mutex_leave;
    void *mutex_try;
    void *open_v2;
    void *release_memory;
    void (*result_error_nomem)(sqlite3_context *);
    void (*result_error_toobig)(sqlite3_context *);
    void *sleep;
    void *soft_heap_limit;
    void *vfs_find;
    void *vfs_register;
    void *vfs_unregister;
    void *xthreadsafe;
    void (*result_zeroblob)(sqlite3_context *, int);
    void *result_error_code;
    void *test_control;
    void (*randomness)(int, void *);
    sqlite3 *(*context_db_handle)(sqlite3_context *);
    void *status;
    int (*limit)(sqlite3 *, int, int);
} sqlite3_api_routines;
#endif /* TEAR_HAVE_SYSTEM_SQLITE3EXT */

#ifndef SQLITE_INNOCUOUS
#define SQLITE_INNOCUOUS 0x000200000
#endif
#ifndef SQLITE_LIMIT_LENGTH
#define SQLITE_LIMIT_LENGTH 0
#endif

static const sqlite3_api_routines *g_tear_sqlite3_api = NULL;

static inline uint64_t tear_sql_sm64(uint64_t seed, uint64_t idx) {
    uint64_t z = seed + (idx + 1ULL) * 0x9e3779b97f4a7c15ULL;
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
    return z ^ (z >> 31);
}

/* Platform-provided hooks implemented in libtear_det.c / libtear_det_mac.c / tear_det.c */
static tear_shm_t *tear_sql_get_shm(void);
static int tear_sql_is_main_thread(void);

/*
 * Dedicated per-(seed, trial_gen) SQLite RNG stream for slot 0 so SQLite's own internal
 * sqlite3Prng initialization (which opens /dev/urandom on the first connection after a reset
 * and consumes 2048 words of shm->rng_counter) never shifts SQL random()/randomblob() results
 * between the first test and subsequent tests or between filtered (-t) and full-file runs.
 */
static volatile long g_tear_sql_rng_lock = 0;
static int g_tear_sql_rng_inited = 0;
static uint64_t g_tear_sql_rng_seed = 0;
static uint32_t g_tear_sql_rng_tgen = 0;
static uint64_t g_tear_sql_rng_counter = 0;

static inline void tear_sql_lock(void) {
#if defined(_MSC_VER)
    while (InterlockedExchange(&g_tear_sql_rng_lock, 1) != 0) {}
#else
    while (__atomic_exchange_n(&g_tear_sql_rng_lock, 1, __ATOMIC_ACQUIRE) != 0) {}
#endif
}

static inline void tear_sql_unlock(void) {
#if defined(_MSC_VER)
    InterlockedExchange(&g_tear_sql_rng_lock, 0);
#else
    __atomic_store_n(&g_tear_sql_rng_lock, 0, __ATOMIC_RELEASE);
#endif
}

static inline uint64_t tear_sql_next_u64(tear_shm_t *shm) {
    uint64_t seed;
    uint64_t idx;
#if defined(_MSC_VER)
    uint32_t slot = (uint32_t)InterlockedCompareExchange((volatile LONG *)&shm->active_slot, 0, 0);
    if (slot > 0 && slot <= TEAR_SHM_MAX_SLOTS) {
        seed = *(volatile uint64_t *)&shm->slots[slot - 1].seed;
        idx = (uint64_t)InterlockedIncrement64((volatile LONG64 *)&shm->slots[slot - 1].rng_counter) - 1ULL;
    } else {
        uint32_t tgen = (uint32_t)InterlockedCompareExchange((volatile LONG *)&shm->trial_gen, 0, 0);
        seed = *(volatile uint64_t *)&shm->seed;
        tear_sql_lock();
        if (!g_tear_sql_rng_inited || g_tear_sql_rng_seed != seed || g_tear_sql_rng_tgen != tgen) {
            g_tear_sql_rng_seed = seed;
            g_tear_sql_rng_tgen = tgen;
            g_tear_sql_rng_counter = 0;
            g_tear_sql_rng_inited = 1;
        }
        idx = g_tear_sql_rng_counter++;
        tear_sql_unlock();
    }
#else
    uint32_t slot = __atomic_load_n(&shm->active_slot, __ATOMIC_ACQUIRE);
    if (slot > 0 && slot <= TEAR_SHM_MAX_SLOTS) {
        seed = __atomic_load_n(&shm->slots[slot - 1].seed, __ATOMIC_RELAXED);
        idx = __atomic_fetch_add(&shm->slots[slot - 1].rng_counter, 1, __ATOMIC_RELAXED);
    } else {
        uint32_t tgen = __atomic_load_n(&shm->trial_gen, __ATOMIC_ACQUIRE);
        seed = __atomic_load_n(&shm->seed, __ATOMIC_RELAXED);
        tear_sql_lock();
        if (!g_tear_sql_rng_inited || g_tear_sql_rng_seed != seed || g_tear_sql_rng_tgen != tgen) {
            g_tear_sql_rng_seed = seed;
            g_tear_sql_rng_tgen = tgen;
            g_tear_sql_rng_counter = 0;
            g_tear_sql_rng_inited = 1;
        }
        idx = g_tear_sql_rng_counter++;
        tear_sql_unlock();
    }
#endif
    return tear_sql_sm64(seed, idx);
}

static inline void tear_sql_bump_rand_counters(tear_shm_t *shm) {
#if defined(_MSC_VER)
    InterlockedIncrement64((volatile LONG64 *)&shm->cnt_sqlite_rand);
    InterlockedIncrement64((volatile LONG64 *)&shm->cnt_libc_rand);
    if (tear_sql_is_main_thread()) {
        InterlockedIncrement64((volatile LONG64 *)&shm->cnt_main_rand);
    }
#else
    __atomic_add_fetch(&shm->cnt_sqlite_rand, 1, __ATOMIC_RELAXED);
    __atomic_add_fetch(&shm->cnt_libc_rand, 1, __ATOMIC_RELAXED);
    if (tear_sql_is_main_thread()) {
        __atomic_add_fetch(&shm->cnt_main_rand, 1, __ATOMIC_RELAXED);
    }
#endif
}

static void tear_sql_random(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    (void)argc;
    (void)argv;
    tear_shm_t *shm = tear_sql_get_shm();
    if (!shm) {
        g_tear_sqlite3_api->result_int64(ctx, 0);
        return;
    }
    tear_sql_bump_rand_counters(shm);
    int64_t val = (int64_t)tear_sql_next_u64(shm);
    g_tear_sqlite3_api->result_int64(ctx, val);
}

static void tear_sql_randomblob(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
    if (argc < 1) {
        g_tear_sqlite3_api->result_zeroblob(ctx, 0);
        return;
    }
    int64_t n64 = g_tear_sqlite3_api->value_int64(argv[0]);
    if (n64 < 1) n64 = 1;
    int64_t max_len = 1000000000LL;
    if (g_tear_sqlite3_api->context_db_handle && g_tear_sqlite3_api->limit) {
        sqlite3 *db = g_tear_sqlite3_api->context_db_handle(ctx);
        if (db) {
            int db_lim = g_tear_sqlite3_api->limit(db, SQLITE_LIMIT_LENGTH, -1);
            if (db_lim > 0 && (int64_t)db_lim < max_len) max_len = (int64_t)db_lim;
        }
    }
    if (n64 > max_len) {
        g_tear_sqlite3_api->result_error_toobig(ctx);
        return;
    }
    int n = (int)n64;
    uint8_t *buf = (uint8_t *)g_tear_sqlite3_api->malloc(n);
    if (!buf) {
        g_tear_sqlite3_api->result_error_nomem(ctx);
        return;
    }
    tear_shm_t *shm = tear_sql_get_shm();
    if (!shm) {
        memset(buf, 0, (size_t)n);
    } else {
        tear_sql_bump_rand_counters(shm);
        int pos = 0;
        while (pos < n) {
            uint64_t w = tear_sql_next_u64(shm);
            int chunk = (n - pos < 8) ? (n - pos) : 8;
            memcpy(buf + pos, &w, (size_t)chunk);
            pos += chunk;
        }
    }
    g_tear_sqlite3_api->result_blob(ctx, buf, n, g_tear_sqlite3_api->free);
}

#if defined(_WIN32)
__declspec(dllexport)
#else
__attribute__((visibility("default")))
#endif
int sqlite3_tearsqlite_init(sqlite3 *db, char **pzErrMsg, const sqlite3_api_routines *pApi) {
    (void)pzErrMsg;
    if (!pApi) return 1;
    g_tear_sqlite3_api = pApi;
    if (pApi->randomness) {
        pApi->randomness(0, NULL);
    }
    int rc = pApi->create_function(
        db, "random", 0, SQLITE_UTF8 | SQLITE_INNOCUOUS, NULL, tear_sql_random, NULL, NULL);
    if (rc != SQLITE_OK) return rc;
    rc = pApi->create_function(
        db, "randomblob", 1, SQLITE_UTF8 | SQLITE_INNOCUOUS, NULL, tear_sql_randomblob, NULL, NULL);
    return rc;
}

#endif /* TEAR_SQLITE_EXT_MIN_H */
