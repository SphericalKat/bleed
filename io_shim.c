// Native per-process disk I/O shim for bleed's write monitor.
// macOS uses libproc RUSAGE_INFO_V4; Linux parses /proc/<pid>/io and /proc/<pid>/comm.

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#if defined(__APPLE__)
#include <libproc.h>
#include <sys/resource.h>
#elif defined(__linux__)
#include <dirent.h>
#include <stdio.h>
#endif

uint32_t bleed_io_list_pids(int32_t *pids_out, size_t pids_len) {
    if (pids_out == NULL || pids_len == 0) {
        return 0;
    }
#if defined(__APPLE__)
    int n = proc_listallpids(pids_out, (int)(pids_len * sizeof(int32_t)));
    if (n <= 0) {
        return 0;
    }
    if ((size_t)n > pids_len) {
        n = (int)pids_len;
    }
    return (uint32_t)n;
#elif defined(__linux__)
    DIR *dir = opendir("/proc");
    if (dir == NULL) {
        return 0;
    }
    uint32_t count = 0;
    struct dirent *entry = NULL;
    while (count < (uint32_t)pids_len && (entry = readdir(dir)) != NULL) {
        const char *name = entry->d_name;
        if (name[0] == '\0') {
            continue;
        }
        int valid = 1;
        long value = 0;
        for (size_t i = 0; name[i] != '\0'; i++) {
            char c = name[i];
            if (c < '0' || c > '9') {
                valid = 0;
                break;
            }
            if (value > 214748364) {
                valid = 0;
                break;
            }
            value = value * 10 + (long)(c - '0');
        }
        if (!valid || value <= 0 || value > 2147483647L) {
            continue;
        }
        pids_out[count++] = (int32_t)value;
    }
    closedir(dir);
    return count;
#else
    (void)pids_out;
    (void)pids_len;
    return 0;
#endif
}

int32_t bleed_io_pid_info(int32_t pid, uint64_t *io_out, size_t io_len, uint8_t *name_out, size_t name_len) {
    if (pid <= 0 || io_out == NULL || io_len < 3 || name_out == NULL || name_len == 0) {
        return -1;
    }
#if defined(__APPLE__)
    struct rusage_info_v4 ru;
    memset(&ru, 0, sizeof(ru));
    if (proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&ru) != 0) {
        return -1;
    }
    io_out[0] = ru.ri_diskio_bytesread;
    io_out[1] = ru.ri_diskio_byteswritten;
    io_out[2] = ru.ri_logical_writes;

    char pathbuf[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath(pid, pathbuf, sizeof(pathbuf)) > 0) {
        const char *base = strrchr(pathbuf, '/');
        const char *name = base != NULL ? base + 1 : pathbuf;
        size_t n = strlen(name);
        if (n > name_len) {
            n = name_len;
        }
        memcpy(name_out, name, n);
        return (int32_t)n;
    }

    char cname[256];
    int got = proc_name(pid, cname, (uint32_t)sizeof(cname));
    if (got > 0) {
        size_t n = (size_t)got;
        if (n > name_len) {
            n = name_len;
        }
        memcpy(name_out, cname, n);
        return (int32_t)n;
    }

    const char *unknown = "unknown";
    size_t n = strlen(unknown);
    if (n > name_len) {
        n = name_len;
    }
    memcpy(name_out, unknown, n);
    return (int32_t)n;
#elif defined(__linux__)
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/io", (int)pid);
    FILE *file = fopen(path, "r");
    if (file == NULL) {
        return -1;
    }
    uint64_t read_bytes = 0;
    uint64_t write_bytes = 0;
    char line[256];
    while (fgets(line, (int)sizeof(line), file) != NULL) {
        unsigned long long value = 0;
        if (sscanf(line, "read_bytes: %llu", &value) == 1) {
            read_bytes = (uint64_t)value;
        } else if (sscanf(line, "write_bytes: %llu", &value) == 1) {
            write_bytes = (uint64_t)value;
        }
    }
    fclose(file);
    io_out[0] = read_bytes;
    io_out[1] = write_bytes;
    io_out[2] = write_bytes;

    snprintf(path, sizeof(path), "/proc/%d/comm", (int)pid);
    file = fopen(path, "r");
    if (file == NULL) {
        return -1;
    }
    char comm[256];
    size_t n = fread(comm, 1, sizeof(comm), file);
    fclose(file);
    while (n > 0 && (comm[n - 1] == '\n' || comm[n - 1] == '\r')) {
        n--;
    }
    if (n == 0) {
        const char *unknown = "unknown";
        n = strlen(unknown);
        if (n > name_len) {
            n = name_len;
        }
        memcpy(name_out, unknown, n);
        return (int32_t)n;
    }
    if (n > name_len) {
        n = name_len;
    }
    memcpy(name_out, comm, n);
    return (int32_t)n;
#else
    (void)io_out;
    (void)io_len;
    (void)name_out;
    (void)name_len;
    return -1;
#endif
}
