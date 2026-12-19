// tgseek-sandbox-exec: runs one shell command of the assistant sandbox (docs/spec.md, sandbox).
//
// The launcher forks. The child confines itself (Landlock, a seccomp filter, resource limits, a
// lower priority) and runs `/bin/sh -c <command>`, or with `--exec` the program and arguments after
// `--` directly (no shell; a stdio MCP server, DU-82, which keeps its standard input). The parent
// stays outside that confinement as the command's supervisor:
//   - it traces every process and thread of the command (ptrace, attached to every new task on
//     fork and clone) and is their child subreaper, so a process that detaches itself (setsid,
//     a double fork) is still adopted, ended and reaped by it (P2);
//   - the filter hands it mode and timestamp changes (chmod, utimensat and their relatives); it
//     serves them only for a path inside the caller's writable directories, drops the set-user-id
//     and set-group-id bits and never runs the call in the command's own context (P1);
//   - with the proxy route Landlock admits TCP connections only to the forwarder's port, and the
//     supervisor also refuses a destination that is not a loopback address (P3);
//   - it watches the processes, the CPU time and the private memory of the whole command and ends
//     it when one passes its limit (P4);
//   - it relays the command's output through real pipes, so /dev/stdout and /dev/stderr work;
//   - when the command ends, times out or is stopped, it ends every process the command left.
// Any setup error prevents execution (exit status 125). `--probe` prints what this kernel allows.
#define _GNU_SOURCE
#include <dirent.h>
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/netlink.h>
#include <linux/openat2.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/resource.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#if defined(__x86_64__)
#define SANDBOX_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define SANDBOX_ARCH AUDIT_ARCH_AARCH64
#else
#error Unsupported sandbox architecture
#endif

// Debian's headers and the deployment kernel need not expose the same ABI.
#define LL_TRUNCATE (1ULL << 14)
#define LL_DEVICE_IOCTL (1ULL << 15)
#define LL_NET_CONNECT_TCP (1ULL << 1)
#define LL_RULE_NET_PORT 2
#define LL_ABSTRACT_SOCKET (1ULL << 0)
#define LL_SIGNAL (1ULL << 1)
struct ll_net_port { uint64_t allowed_access; uint64_t port; };

#ifndef SYS_fchmodat2
#define SYS_fchmodat2 452  // the same number on both supported architectures
#endif
#define NR_SETXATTRAT 463
#define NR_REMOVEXATTRAT 466
#ifndef SYS_pidfd_getfd
#define SYS_pidfd_getfd 438
#endif
#ifndef NT_ARM_SYSTEM_CALL
#define NT_ARM_SYSTEM_CALL 0x404
#endif
#define IOPRIO_WHO_PROCESS 1
#define REPORT_ENV "TGSEEK_SANDBOX_REPORT"
#define PROTOCOL_VERSION 3

enum net_mode { NET_OFFLINE, NET_DIRECT, NET_PROXY };

static struct {
    const char *workspace, *mount, *toolbox, *skills, *data, *command;
    // `--exec`: the program (an absolute path) and its arguments, run without a shell.
    char **exec_argv;
    int toolbox_writable, owner, nice, exec_mode;
    enum net_mode net;
    unsigned proxy_port;
    unsigned long long fsize, max_procs, max_cpu_sec, max_mem_bytes, data_limit;
} cfg = { .nice = 10 };

static void fail(const char *message) {
    perror(message);
    _exit(125);
}

static void fail_usage(const char *message) {
    fprintf(stderr, "%s\n", message);
    _exit(125);
}

static int landlock_abi(void) {
    return (int)syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
}

static long long monotonic_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (long long)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int contains(const char *parent, const char *path) {
    size_t length = strlen(parent);
    return strcmp(parent, "/") == 0 ||
        (strncmp(parent, path, length) == 0 && (path[length] == '/' || path[length] == '\0'));
}

// ---- What a program may see of the service ----------------------------------------------------

// A process of the service's own user that is still dumpable would expose its environment, memory
// and open files to anything that may read /proc. Landlock already refuses those reads across its
// domains; /proc is opened to an owner's command only when the service process (the launcher's
// parent) and PID 1 are also non-dumpable or belong to another user (SB-3).
static int process_protected(pid_t pid) {
    char path[48];
    struct stat info;
    if (pid <= 0 || pid == getpid()) return 1;
    // Not /proc/<pid> itself: that directory keeps the task's uid whatever its dumpable state.
    snprintf(path, sizeof path, "/proc/%d/environ", (int)pid);
    if (stat(path, &info) < 0) return errno == ENOENT;
    return info.st_uid != getuid();
}

static int proc_protected(void) {
    return process_protected(getppid()) && process_protected(1);
}

// ---- Landlock ---------------------------------------------------------------------------------

static void allow_path(int rules, const char *path, uint64_t access, const char *private_data, int optional) {
    struct stat info;
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) {
        if (optional && (errno == ENOENT || errno == ENOTDIR)) return;
        fail("Sandbox cannot open a permitted path");
    }
    if (private_data) {
        char *resolved = realpath(path, NULL);
        if (!resolved) fail("Sandbox cannot resolve a runtime path");
        if (contains(resolved, private_data) || contains(private_data, resolved)) {
            errno = EACCES;
            fail("Sandbox runtime path overlaps private data");
        }
        free(resolved);
    }
    if (fstat(fd, &info) < 0) fail("Sandbox cannot inspect a permitted path");
    if (!S_ISDIR(info.st_mode)) access &= LANDLOCK_ACCESS_FS_EXECUTE |
        LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LL_TRUNCATE;
    struct landlock_path_beneath_attr rule = { .allowed_access = access, .parent_fd = fd };
    if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) < 0)
        fail("Sandbox cannot add a filesystem rule");
    close(fd);
}

// System paths every command reads: programs, libraries, the loader's, resolver's, TLS, font and
// package manager configuration. None may overlap DATA_DIR; a missing one is skipped.
static const char *const system_paths[] = {
    "/bin", "/lib", "/lib64", "/usr/bin", "/usr/lib", "/usr/lib64", "/usr/libexec", "/usr/local/bin",
    "/usr/local/lib", "/usr/local/share", "/usr/share",
    "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/localtime", "/etc/timezone",
    "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/resolv.conf", "/etc/hosts", "/etc/hostname",
    "/etc/gai.conf", "/etc/host.conf", "/etc/debian_version", "/etc/dpkg", "/etc/apt", "/etc/ssl/certs",
    "/etc/ssl/openssl.cnf", "/etc/mime.types", "/etc/protocols", "/etc/services", "/etc/fonts",
    // The list of installed packages: `tgseek-pkg` must not unpack again what the image already has (TB-2).
    "/var/lib/dpkg/status",
    "/sys/devices/system/cpu",
};

// System-wide figures any process may read (CPU, memory, load); nothing about other processes.
static const char *const proc_figures[] = {
    "/proc/cpuinfo", "/proc/meminfo", "/proc/stat", "/proc/uptime", "/proc/loadavg", "/proc/version",
};

static void confine_files(int abi, int proc_visible) {
    const uint64_t read = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    const uint64_t read_exec = read | LANDLOCK_ACCESS_FS_EXECUTE;
    const uint64_t truncate = abi >= 3 ? LL_TRUNCATE : 0;
    const uint64_t writable = read_exec | LANDLOCK_ACCESS_FS_WRITE_FILE |
        LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR |
        LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_SYM |
        (abi >= 2 ? LANDLOCK_ACCESS_FS_REFER : 0) | truncate;
    const uint64_t device = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE;
    const uint64_t shared_memory = read | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_MAKE_REG |
        LANDLOCK_ACCESS_FS_REMOVE_FILE | truncate;
    struct ruleset_policy { uint64_t fs, net, scoped; } policy = {
        .fs = writable | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
            LANDLOCK_ACCESS_FS_MAKE_SOCK | (abi >= 5 ? LL_DEVICE_IOCTL : 0),
        // With the proxy route only the forwarder's port may be connected to (P3).
        .net = cfg.net == NET_PROXY && abi >= 4 ? LL_NET_CONNECT_TCP : 0,
        .scoped = abi >= 6 ? LL_ABSTRACT_SOCKET | LL_SIGNAL : 0,
    };
    size_t policy_size = sizeof(policy);
    if (abi < 4) policy_size = offsetof(struct ruleset_policy, net);
    else if (abi < 6) policy_size = offsetof(struct ruleset_policy, scoped);
    int rules = (int)syscall(SYS_landlock_create_ruleset, &policy, policy_size, 0);
    if (rules < 0) fail("Sandbox cannot create a Landlock ruleset");

    for (size_t i = 0; i < sizeof(system_paths) / sizeof(system_paths[0]); i++)
        allow_path(rules, system_paths[i], read_exec, cfg.data, 1);
    allow_path(rules, "/dev/null", device, cfg.data, 0);
    allow_path(rules, "/dev/zero", device, cfg.data, 1);
    allow_path(rules, "/dev/full", device, cfg.data, 1);
    allow_path(rules, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE, cfg.data, 1);
    allow_path(rules, "/dev/random", LANDLOCK_ACCESS_FS_READ_FILE, cfg.data, 1);
    for (size_t i = 0; i < sizeof(proc_figures) / sizeof(proc_figures[0]); i++)
        allow_path(rules, proc_figures[i], LANDLOCK_ACCESS_FS_READ_FILE, cfg.data, 1);
    if (cfg.owner) {
        // Shared memory is visible to every process of the same user: owners only (D17).
        allow_path(rules, "/dev/shm", shared_memory, cfg.data, 1);
    }
    if (cfg.owner && proc_visible) {
        // Processes of other domains stay unreadable: Landlock refuses ptrace access across domains,
        // and the service is non-dumpable (checked above).
        allow_path(rules, "/proc", read, cfg.data, 0);
    } else {
        // Bun needs its memory map. This rule names the PID that `exec` keeps (the shell's).
        allow_path(rules, "/proc/self/maps", LANDLOCK_ACCESS_FS_READ_FILE, cfg.data, 0);
    }
    allow_path(rules, cfg.workspace, writable, NULL, 0);
    if (cfg.mount) allow_path(rules, cfg.mount, writable, NULL, 0);
    // Only an owner installs into the toolbox; a member's command reads and runs it (D8).
    if (cfg.toolbox) allow_path(rules, cfg.toolbox, cfg.toolbox_writable ? writable : read_exec, NULL, 1);
    // The scripts of the skills that are on in this conversation (SK-2): read and execute only, for owners and
    // members alike, and never a writable root, so no command can change, chmod or remove them.
    if (cfg.skills) allow_path(rules, cfg.skills, read_exec, NULL, 0);
    if (policy.net) {
        struct ll_net_port port = { .allowed_access = LL_NET_CONNECT_TCP, .port = cfg.proxy_port };
        if (syscall(SYS_landlock_add_rule, rules, LL_RULE_NET_PORT, &port, 0) < 0)
            fail("Sandbox cannot add a network rule");
    }
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 || syscall(SYS_landlock_restrict_self, rules, 0) < 0)
        fail("Sandbox cannot enforce the Landlock ruleset");
    close(rules);
}

// ---- seccomp ----------------------------------------------------------------------------------

#define MAX_FILTER 512
static struct sock_filter filter[MAX_FILTER];
static unsigned short filter_length;

static void emit(unsigned short code, unsigned int k, unsigned char jt, unsigned char jf) {
    if (filter_length >= MAX_FILTER) fail_usage("Sandbox syscall filter is too large");
    filter[filter_length++] = (struct sock_filter){ code, jt, jf, k };
}

static void load_nr(void) { emit(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr), 0, 0); }
// The low 32 bits of an argument (both supported architectures are little-endian).
static void load_arg(int i) { emit(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[i]), 0, 0); }
static void ret(unsigned int action) { emit(BPF_RET | BPF_K, action, 0, 0); }

static void on(long nr, unsigned int action) {
    if (nr < 0) return;
    emit(BPF_JMP | BPF_JEQ | BPF_K, (unsigned int)nr, 0, 1);
    ret(action);
}

// A block that runs only for one system call; it must end in a return or reload the number.
static unsigned short begin(long nr) {
    emit(BPF_JMP | BPF_JEQ | BPF_K, (unsigned int)nr, 0, 0);
    return (unsigned short)(filter_length - 1);
}

static void end(unsigned short at) {
    if (filter_length - at - 1 > 255) fail_usage("Sandbox syscall filter block is too long");
    filter[at].jf = (unsigned char)(filter_length - at - 1);
}

#define EPERM_ACTION (SECCOMP_RET_ERRNO | EPERM)
#define TRACE_ACTION (SECCOMP_RET_TRACE | 0x7467)

// Allowed only for the calling process: argument `arg` must be 0.
static void self_only(long nr, int arg) {
    unsigned short at = begin(nr);
    load_arg(arg);
    emit(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0);
    ret(EPERM_ACTION);
    load_nr();
    end(at);
}

// Allowed only when argument `a` is `va` and argument `b` is 0 (a "which, who" pair naming the caller).
static void which_self(long nr, int a, unsigned int va, int b) {
    unsigned short at = begin(nr);
    load_arg(a);
    emit(BPF_JMP | BPF_JEQ | BPF_K, va, 1, 0);
    ret(EPERM_ACTION);
    load_arg(b);
    emit(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0);
    ret(EPERM_ACTION);
    load_nr();
    end(at);
}

// Refused when argument `arg` has any bit of `mask` set.
static void deny_flags(long nr, int arg, unsigned int mask) {
    unsigned short at = begin(nr);
    load_arg(arg);
    emit(BPF_JMP | BPF_JSET | BPF_K, mask, 0, 1);
    ret(EPERM_ACTION);
    load_nr();
    end(at);
}

// Before ABI 3, Landlock mediates writes on open but does not cover truncation by itself.
static void truncation_needs_write(long nr, int arg) {
    unsigned short at = begin(nr);
    load_arg(arg);
    emit(BPF_JMP | BPF_JSET | BPF_K, O_TRUNC, 0, 4);
    emit(BPF_ALU | BPF_AND | BPF_K, O_ACCMODE, 0, 0);
    emit(BPF_JMP | BPF_JEQ | BPF_K, O_RDONLY, 1, 0);
    emit(BPF_JMP | BPF_JEQ | BPF_K, O_ACCMODE, 0, 1);
    ret(EPERM_ACTION);
    load_nr();
    end(at);
}

static void restrict_syscalls(int abi) {
    filter_length = 0;
    emit(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch), 0, 0);
    emit(BPF_JMP | BPF_JEQ | BPF_K, SANDBOX_ARCH, 1, 0);
    ret(SECCOMP_RET_KILL_PROCESS);
    load_nr();
#if defined(__x86_64__)
    emit(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1);  // The x32 ABI.
    ret(SECCOMP_RET_KILL_PROCESS);
#endif
    // Other processes' memory, kernel keyrings, io_uring, namespaces and mounts, extended attributes
    // and owners stay closed.
    const long denied[] = {
        SYS_ptrace, SYS_process_vm_readv, SYS_process_vm_writev, SYS_pidfd_getfd, SYS_io_uring_setup,
        SYS_keyctl, SYS_add_key, SYS_request_key, SYS_mount, SYS_umount2, SYS_unshare, SYS_setns,
        SYS_open_tree, SYS_move_mount, SYS_fsopen, SYS_fsconfig, SYS_fsmount, SYS_fspick, SYS_mount_setattr,
        SYS_pivot_root, SYS_chroot, SYS_process_madvise, SYS_process_mrelease, SYS_kcmp,
        SYS_perf_event_open, SYS_bpf, SYS_userfaultfd, SYS_fanotify_init, SYS_open_by_handle_at,
        SYS_setxattr, SYS_lsetxattr, SYS_fsetxattr, SYS_removexattr, SYS_lremovexattr, SYS_fremovexattr,
        NR_SETXATTRAT, NR_REMOVEXATTRAT, SYS_fchown, SYS_fchownat,
#ifdef SYS_chown
        SYS_chown, SYS_lchown,
#endif
    };
    for (size_t i = 0; i < sizeof(denied) / sizeof(denied[0]); i++) on(denied[i], EPERM_ACTION);
    // Mode and timestamp changes are served by the supervisor (P1).
    const long traced[] = {
        SYS_fchmod, SYS_fchmodat, SYS_fchmodat2, SYS_utimensat,
#ifdef SYS_chmod
        SYS_chmod, SYS_utime, SYS_utimes, SYS_futimesat,
#endif
    };
    for (size_t i = 0; i < sizeof(traced) / sizeof(traced[0]); i++) on(traced[i], TRACE_ACTION);
    // Priority, scheduling and limits only of the calling process: never of the service.
    which_self(SYS_setpriority, 0, PRIO_PROCESS, 1);
    which_self(SYS_ioprio_set, 0, IOPRIO_WHO_PROCESS, 1);
    self_only(SYS_sched_setscheduler, 0);
    self_only(SYS_sched_setparam, 0);
    self_only(SYS_sched_setattr, 0);
    self_only(SYS_prlimit64, 0);
    if (abi < 3) {
        on(SYS_truncate, EPERM_ACTION);
        on(SYS_openat2, SECCOMP_RET_ERRNO | ENOSYS);
#ifdef SYS_open
        truncation_needs_write(SYS_open, 1);
#endif
        truncation_needs_write(SYS_openat, 2);
    }
    if (abi < 6) {
        // Older kernels cannot scope signals to the processes of this sandbox.
        const long signals[] = { SYS_kill, SYS_tkill, SYS_tgkill, SYS_pidfd_send_signal, SYS_rt_sigqueueinfo, SYS_rt_tgsigqueueinfo };
        for (size_t i = 0; i < sizeof(signals) / sizeof(signals[0]); i++) on(signals[i], EPERM_ACTION);
    }
    // No new namespaces; clone3 is refused so that the C library falls back to clone. CLONE_UNTRACED
    // would keep a child out of the supervisor's tracing, and so out of PTRACE_O_EXITKILL (P2).
    on(SYS_clone3, SECCOMP_RET_ERRNO | ENOSYS);
    deny_flags(SYS_clone, 0, CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWIPC |
        CLONE_NEWCGROUP | CLONE_NEWUTS | CLONE_UNTRACED);

    if (cfg.net == NET_OFFLINE) {
        on(SYS_socket, EPERM_ACTION);
    } else if (cfg.net == NET_DIRECT) {
        if (abi < 6) {
            // Older kernels cannot scope abstract Unix sockets.
            unsigned short at = begin(SYS_socket);
            load_arg(0);
            emit(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 0, 1);
            ret(EPERM_ACTION);
            load_nr();
            end(at);
        }
    } else {
        // Proxy route: TCP streams (to the forwarder), routing netlink and, where they are scoped,
        // Unix sockets. No UDP, so name lookups cannot leave around the proxy.
        unsigned short at = begin(SYS_socket);
        load_arg(0);
        emit(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 0, 1);
        ret(abi >= 6 ? SECCOMP_RET_ALLOW : EPERM_ACTION);
        emit(BPF_JMP | BPF_JEQ | BPF_K, AF_NETLINK, 0, 4);
        load_arg(2);
        emit(BPF_JMP | BPF_JEQ | BPF_K, NETLINK_ROUTE, 0, 1);
        ret(SECCOMP_RET_ALLOW);
        ret(EPERM_ACTION);
        emit(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 1, 0);
        emit(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 0, 7);
        load_arg(1);
        emit(BPF_ALU | BPF_AND | BPF_K, 0xf, 0, 0);  // SOCK_TYPE_MASK
        emit(BPF_JMP | BPF_JEQ | BPF_K, SOCK_STREAM, 0, 4);
        load_arg(2);
        emit(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0);
        emit(BPF_JMP | BPF_JEQ | BPF_K, IPPROTO_TCP, 0, 1);
        ret(SECCOMP_RET_ALLOW);
        ret(EPERM_ACTION);
        end(at);
        // The supervisor checks the destination: a loopback address on the forwarder's port (P3).
        on(SYS_connect, TRACE_ACTION);
        // TCP Fast Open connects without connect(): refused.
        deny_flags(SYS_sendto, 3, MSG_FASTOPEN);
        deny_flags(SYS_sendmsg, 2, MSG_FASTOPEN);
        deny_flags(SYS_sendmmsg, 3, MSG_FASTOPEN);
    }
    ret(SECCOMP_RET_ALLOW);

    struct sock_fprog program = { .len = filter_length, .filter = filter };
    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) < 0) fail("Sandbox cannot install syscall restrictions");
}

// ---- Registers of a stopped tracee ------------------------------------------------------------

static int get_regs(pid_t tid, struct user_regs_struct *regs) {
    struct iovec io = { regs, sizeof *regs };
    return ptrace(PTRACE_GETREGSET, tid, (void *)NT_PRSTATUS, &io) < 0 ? -1 : 0;
}

static long reg_nr(const struct user_regs_struct *regs) {
#if defined(__x86_64__)
    return (long)regs->orig_rax;
#else
    return (long)regs->regs[8];
#endif
}

static unsigned long long reg_arg(const struct user_regs_struct *regs, int i) {
#if defined(__x86_64__)
    switch (i) {
    case 0: return regs->rdi;
    case 1: return regs->rsi;
    case 2: return regs->rdx;
    case 3: return regs->r10;
    case 4: return regs->r8;
    default: return regs->r9;
    }
#else
    return regs->regs[i];
#endif
}

// The system call is not run; the tracee sees `result` (0 or -errno) as its return value.
static void skip_syscall(pid_t tid, struct user_regs_struct *regs, long result) {
#if defined(__x86_64__)
    regs->orig_rax = (unsigned long long)-1;
    regs->rax = (unsigned long long)result;
    struct iovec io = { regs, sizeof *regs };
    ptrace(PTRACE_SETREGSET, tid, (void *)NT_PRSTATUS, &io);
#else
    int none = -1;
    struct iovec number = { &none, sizeof none };
    ptrace(PTRACE_SETREGSET, tid, (void *)NT_ARM_SYSTEM_CALL, &number);
    regs->regs[0] = (unsigned long long)result;
    struct iovec io = { regs, sizeof *regs };
    ptrace(PTRACE_SETREGSET, tid, (void *)NT_PRSTATUS, &io);
#endif
}

static int read_memory(pid_t tid, unsigned long long address, void *out, size_t size) {
    struct iovec local = { out, size }, remote = { (void *)(uintptr_t)address, size };
    return process_vm_readv(tid, &local, 1, &remote, 1, 0) == (ssize_t)size ? 0 : -1;
}

// A NUL-terminated string of the tracee, read page by page. 0, -EFAULT or -ENAMETOOLONG.
static int read_string(pid_t tid, unsigned long long address, char *out, size_t size) {
    size_t length = 0;
    while (length < size) {
        size_t page = 4096 - ((address + length) & 4095);
        size_t chunk = page < size - length ? page : size - length;
        struct iovec local = { out + length, chunk }, remote = { (void *)(uintptr_t)(address + length), chunk };
        ssize_t got = process_vm_readv(tid, &local, 1, &remote, 1, 0);
        if (got <= 0) return -EFAULT;
        void *end = memchr(out + length, '\0', (size_t)got);
        if (end) return 0;
        length += (size_t)got;
    }
    return -ENAMETOOLONG;
}

// ---- P1: mode and timestamp changes inside the writable directories -------------------------

struct root { char path[PATH_MAX]; size_t length; int fd; };
static struct root roots[4];
static int root_count;

static void add_root(const char *path) {
    if (!path || !*path) return;
    struct root *root = &roots[root_count];
    if (!realpath(path, root->path)) fail("Sandbox cannot resolve a writable directory");
    root->length = strlen(root->path);
    root->fd = open(root->path, O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (root->fd < 0) fail("Sandbox cannot open a writable directory");
    root_count++;
}

enum change_kind { CHANGE_MODE, CHANGE_TIMES };

struct change {
    enum change_kind kind;
    int by_fd;           // the call names a descriptor (fchmod, futimens), not a path
    int dirfd;
    int follow;          // follow a trailing symbolic link
    mode_t mode;
    int now;             // set both times to now
    struct timespec times[2];
    char path[PATH_MAX];
};

static int open_proc_link(pid_t tid, const char *what, int fd) {
    char link[64];
    if (fd == AT_FDCWD) snprintf(link, sizeof link, "/proc/%d/cwd", (int)tid);
    else snprintf(link, sizeof link, "/proc/%d/%s/%d", (int)tid, what, fd);
    int opened = open(link, O_PATH | O_CLOEXEC);
    if (opened < 0) return errno == ENOENT ? -EBADF : -EACCES;
    return opened;
}

// The object the tracee named, resolved as the kernel would for it, as an O_PATH descriptor.
static int open_target(pid_t tid, const struct change *change) {
    if (change->by_fd) {
        if (change->dirfd < 0 && change->dirfd != AT_FDCWD) return -EBADF;
        return open_proc_link(tid, "fd", change->dirfd);
    }
    if (!change->path[0]) return -ENOENT;
    int base = -1;
    if (change->path[0] != '/') {
        if (change->dirfd < 0 && change->dirfd != AT_FDCWD) return -EBADF;
        base = open_proc_link(tid, "fd", change->dirfd);
        if (base < 0) return base;
    }
    struct open_how how = {
        .flags = O_PATH | O_CLOEXEC | (change->follow ? 0 : O_NOFOLLOW),
        .resolve = RESOLVE_NO_MAGICLINKS,
    };
    int target = (int)syscall(SYS_openat2, base < 0 ? AT_FDCWD : base, change->path, &how, sizeof how);
    int error = errno;
    if (base >= 0) close(base);
    return target < 0 ? -error : target;
}

// Re-opens `target` beneath the writable directory that holds it, without following any link.
// Returns that descriptor, or -EPERM when the object lies outside every writable directory.
static int beneath_root(int target, int *is_root) {
    char link[64], real[PATH_MAX];
    snprintf(link, sizeof link, "/proc/self/fd/%d", target);
    ssize_t length = readlink(link, real, sizeof real - 1);
    if (length <= 0) return -EPERM;
    real[length] = '\0';
    if (real[0] != '/') return -EPERM;  // a pipe, a socket, an anonymous inode
    for (int i = 0; i < root_count; i++) {
        const struct root *root = &roots[i];
        if (strncmp(real, root->path, root->length) != 0) continue;
        if (real[root->length] != '/' && real[root->length] != '\0') continue;
        const char *rel = real[root->length] ? real + root->length + 1 : ".";
        struct open_how how = {
            .flags = O_PATH | O_CLOEXEC | O_NOFOLLOW,
            .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
        };
        int verified = (int)syscall(SYS_openat2, root->fd, rel, &how, sizeof how);
        if (verified < 0) {
            if (errno == ENOENT && length >= 10 && strcmp(real + length - 10, " (deleted)") == 0) return -ENOENT;
            return -EPERM;
        }
        struct stat a, b;
        if (fstat(target, &a) < 0 || fstat(verified, &b) < 0 || a.st_dev != b.st_dev || a.st_ino != b.st_ino) {
            close(verified);
            return -EPERM;
        }
        *is_root = strcmp(rel, ".") == 0;
        return verified;
    }
    return -EPERM;
}

static long perform_change(pid_t tid, const struct change *change) {
    if (change->kind == CHANGE_TIMES && !change->now &&
        change->times[0].tv_nsec == UTIME_OMIT && change->times[1].tv_nsec == UTIME_OMIT) return 0;
    int target = open_target(tid, change);
    if (target < 0) return target;
    int is_root = 0;
    int object = beneath_root(target, &is_root);
    close(target);
    if (object < 0) return object;
    struct stat info;
    long result = 0;
    if (fstat(object, &info) < 0) {
        result = -errno;
    } else if (change->kind == CHANGE_MODE) {
        // A writable directory keeps its own mode; set-user-id and set-group-id are never set.
        mode_t mode = change->mode & 07777 & ~(mode_t)(S_ISUID | S_ISGID);
        if (is_root) result = -EPERM;
        else if (S_ISLNK(info.st_mode)) result = -EOPNOTSUPP;
        else if (syscall(SYS_fchmodat2, object, "", mode, AT_EMPTY_PATH) < 0) {
            if (errno == ENOSYS) {
                char link[64];
                snprintf(link, sizeof link, "/proc/self/fd/%d", object);
                result = chmod(link, mode) < 0 ? -errno : 0;
            } else {
                result = -errno;
            }
        }
    } else {
        const struct timespec *times = change->now ? NULL : change->times;
        int flags = AT_EMPTY_PATH | (S_ISLNK(info.st_mode) ? AT_SYMLINK_NOFOLLOW : 0);
        result = syscall(SYS_utimensat, object, "", times, flags) < 0 ? -errno : 0;
        if (result == -EINVAL && !S_ISLNK(info.st_mode)) {
            // Kernels without AT_EMPTY_PATH here: the descriptor's own entry names the same inode.
            char link[64];
            snprintf(link, sizeof link, "/proc/self/fd/%d", object);
            result = syscall(SYS_utimensat, AT_FDCWD, link, times, 0) < 0 ? -errno : 0;
        }
    }
    close(object);
    return result;
}

static int valid_nsec(long nsec) {
    return (nsec >= 0 && nsec <= 999999999) || nsec == UTIME_NOW || nsec == UTIME_OMIT;
}

// Reads the call's arguments; returns 0, or -errno to answer without changing anything.
static long describe_change(pid_t tid, const struct user_regs_struct *regs, long nr, struct change *change) {
    memset(change, 0, sizeof *change);
    change->dirfd = AT_FDCWD;
    change->follow = 1;
    unsigned long long path = 0, times = 0;
    int timeval = 0, utimbuf = 0, flags = 0;
    if (nr == SYS_fchmod) {
        change->kind = CHANGE_MODE;
        change->by_fd = 1;
        change->dirfd = (int)reg_arg(regs, 0);
        change->mode = (mode_t)reg_arg(regs, 1);
        return change->dirfd < 0 ? -EBADF : 0;  // AT_FDCWD names no open file here
    } else if (nr == SYS_fchmodat || nr == SYS_fchmodat2) {
        change->kind = CHANGE_MODE;
        change->dirfd = (int)reg_arg(regs, 0);
        path = reg_arg(regs, 1);
        change->mode = (mode_t)reg_arg(regs, 2);
        if (nr == SYS_fchmodat2) flags = (int)reg_arg(regs, 3);
#ifdef SYS_chmod
    } else if (nr == SYS_chmod) {
        change->kind = CHANGE_MODE;
        path = reg_arg(regs, 0);
        change->mode = (mode_t)reg_arg(regs, 1);
    } else if (nr == SYS_utime || nr == SYS_utimes) {
        change->kind = CHANGE_TIMES;
        path = reg_arg(regs, 0);
        times = reg_arg(regs, 1);
        utimbuf = nr == SYS_utime;
        timeval = nr == SYS_utimes;
    } else if (nr == SYS_futimesat) {
        change->kind = CHANGE_TIMES;
        change->dirfd = (int)reg_arg(regs, 0);
        path = reg_arg(regs, 1);
        times = reg_arg(regs, 2);
        timeval = 1;
        if (!path) {
            if (change->dirfd == AT_FDCWD) return -EFAULT;
            change->by_fd = 1;
        }
#endif
    } else if (nr == SYS_utimensat) {
        change->kind = CHANGE_TIMES;
        change->dirfd = (int)reg_arg(regs, 0);
        path = reg_arg(regs, 1);
        times = reg_arg(regs, 2);
        flags = (int)reg_arg(regs, 3);
        if (!path) {
            if (change->dirfd == AT_FDCWD) return -EFAULT;
            change->by_fd = 1;
        }
    } else {
        return -ENOSYS;
    }
    if (flags & ~(AT_SYMLINK_NOFOLLOW | AT_EMPTY_PATH)) return -EINVAL;
    if (flags & AT_SYMLINK_NOFOLLOW) change->follow = 0;
    if (path) {
        long read = read_string(tid, path, change->path, sizeof change->path);
        if (read < 0) return read;
        if (!change->path[0] && (flags & AT_EMPTY_PATH)) change->by_fd = 1;
    }
    if (change->kind == CHANGE_TIMES) {
        if (!times) {
            change->now = 1;
        } else if (utimbuf) {
            struct { long actime, modtime; } value;
            if (read_memory(tid, times, &value, sizeof value) < 0) return -EFAULT;
            change->times[0] = (struct timespec){ value.actime, 0 };
            change->times[1] = (struct timespec){ value.modtime, 0 };
        } else if (timeval) {
            struct timeval value[2];
            if (read_memory(tid, times, value, sizeof value) < 0) return -EFAULT;
            for (int i = 0; i < 2; i++) {
                if (value[i].tv_usec < 0 || value[i].tv_usec >= 1000000) return -EINVAL;
                change->times[i] = (struct timespec){ value[i].tv_sec, value[i].tv_usec * 1000 };
            }
        } else {
            if (read_memory(tid, times, change->times, sizeof change->times) < 0) return -EFAULT;
            if (!valid_nsec(change->times[0].tv_nsec) || !valid_nsec(change->times[1].tv_nsec)) return -EINVAL;
        }
    }
    return 0;
}

// ---- P3: connections with the proxy route -----------------------------------------------------

static int is_loopback(const struct sockaddr_storage *address) {
    if (address->ss_family == AF_INET) {
        const struct sockaddr_in *v4 = (const struct sockaddr_in *)address;
        return (ntohl(v4->sin_addr.s_addr) >> 24) == 127;
    }
    const struct sockaddr_in6 *v6 = (const struct sockaddr_in6 *)address;
    const unsigned char *b = v6->sin6_addr.s6_addr;
    static const unsigned char loopback[16] = { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 };
    static const unsigned char mapped[12] = { 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff };
    return memcmp(b, loopback, 16) == 0 || (memcmp(b, mapped, 12) == 0 && b[12] == 127);
}

#define CONTINUE_CALL 1

// With the proxy route a TCP connection may only go to the forwarder: a loopback address on its port.
// Landlock (ABI 4 and later) enforces the port in the kernel. The address is checked here, on a copy:
// another thread of the command could still rewrite it before the kernel reads it, so this check is a
// second line, not the boundary (docs/spec.md, sandbox egress).
static long check_connect(pid_t tid, const struct user_regs_struct *regs) {
    unsigned long long address_at = reg_arg(regs, 1);
    socklen_t length = (socklen_t)reg_arg(regs, 2);
    struct sockaddr_storage address;
    memset(&address, 0, sizeof address);
    if (length < sizeof(sa_family_t)) return CONTINUE_CALL;
    if (length > sizeof address) length = sizeof address;
    if (read_memory(tid, address_at, &address, length) < 0) return -EFAULT;
    unsigned port;
    if (address.ss_family == AF_INET && length >= sizeof(struct sockaddr_in)) {
        port = ntohs(((const struct sockaddr_in *)&address)->sin_port);
    } else if (address.ss_family == AF_INET6 && length >= sizeof(struct sockaddr_in6)) {
        port = ntohs(((const struct sockaddr_in6 *)&address)->sin6_port);
    } else if (address.ss_family == AF_INET || address.ss_family == AF_INET6) {
        return -EINVAL;
    } else {
        return CONTINUE_CALL;  // Unix and netlink sockets: Landlock and the filter decide
    }
    return is_loopback(&address) && port == cfg.proxy_port ? CONTINUE_CALL : -EACCES;
}

static void serve_seccomp_stop(pid_t tid) {
    struct user_regs_struct regs;
    if (get_regs(tid, &regs) < 0) return;
    // Decided by the number, never by the filter's data: a filter the command stacks may override it.
    long nr = reg_nr(&regs);
    if (nr == SYS_connect) {
        if (cfg.net != NET_PROXY) return;
        long result = check_connect(tid, &regs);
        if (result != CONTINUE_CALL) skip_syscall(tid, &regs, result);
        return;
    }
    struct change change;
    long result = describe_change(tid, &regs, nr, &change);
    if (result == -ENOSYS) return;  // not a call this supervisor serves
    if (result == 0) result = perform_change(tid, &change);
    skip_syscall(tid, &regs, result);
}

// ---- P2 and P4: the command's process tree ----------------------------------------------------

#define MAX_TREE 16384
static pid_t tree[MAX_TREE];
static int tree_size;
static long clock_ticks;

static void read_children(const char *path) {
    char buffer[65536];
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    ssize_t got = read(fd, buffer, sizeof buffer - 1);
    close(fd);
    if (got <= 0) return;
    buffer[got] = '\0';
    for (char *p = buffer; *p;) {
        char *end;
        long pid = strtol(p, &end, 10);
        if (end == p) break;
        if (pid > 0 && tree_size < MAX_TREE) tree[tree_size++] = (pid_t)pid;
        p = end;
        while (*p == ' ' || *p == '\n') p++;
    }
}

// Every process descended from the supervisor (orphans are adopted by it, the subreaper).
static void collect_tree(void) {
    tree_size = 0;
    char path[320];
    pid_t self = getpid();
    snprintf(path, sizeof path, "/proc/%d/task/%d/children", (int)self, (int)self);
    read_children(path);
    for (int i = 0; i < tree_size; i++) {
        char dir_path[32];
        snprintf(dir_path, sizeof dir_path, "/proc/%d/task", (int)tree[i]);
        DIR *dir = opendir(dir_path);
        if (!dir) continue;
        for (struct dirent *entry; (entry = readdir(dir));) {
            if (entry->d_name[0] == '.') continue;
            snprintf(path, sizeof path, "/proc/%d/task/%s/children", (int)tree[i], entry->d_name);
            read_children(path);
        }
        closedir(dir);
    }
}

struct usage { long long cpu_ticks; long long tasks; long long anon_kib; };

static void read_usage(pid_t pid, struct usage *usage) {
    char path[48], buffer[2048];
    snprintf(path, sizeof path, "/proc/%d/stat", (int)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    ssize_t got = read(fd, buffer, sizeof buffer - 1);
    close(fd);
    if (got <= 0) return;
    buffer[got] = '\0';
    char *p = strrchr(buffer, ')');
    if (!p) return;
    p += 2;
    // Fields after the name: state(0) ... utime(11) stime(12) cutime(13) cstime(14) ... num_threads(17).
    long long field[18] = { 0 };
    for (int i = 0; i < 18 && *p; i++) {
        char *end;
        field[i] = i == 0 ? 0 : strtoll(p, &end, 10);
        p = i == 0 ? p + 1 : end;
        while (*p == ' ') p++;
    }
    usage->cpu_ticks += field[11] + field[12] + field[13] + field[14];
    usage->tasks += field[17];
    snprintf(path, sizeof path, "/proc/%d/status", (int)pid);
    FILE *status = fopen(path, "re");
    if (!status) return;
    char line[256];
    while (fgets(line, sizeof line, status)) {
        if (strncmp(line, "RssAnon:", 8) == 0) {
            usage->anon_kib += strtoll(line + 8, NULL, 10);
            break;
        }
    }
    fclose(status);
}

static const char *limit_hit;  // memory, cpu, procs, fsize: the command was ended for it
static long long tasks_at_count, new_tasks_since_count;

static void signal_tree(int signal) {
    collect_tree();
    for (int i = 0; i < tree_size; i++) kill(tree[i], signal);
}

enum phase { RUNNING, ENDING, KILLING };
static enum phase phase = RUNNING;
static long long phase_deadline;

static void end_command(int grace_ms) {
    if (phase == KILLING || (phase == ENDING && grace_ms > 0)) return;
    if (grace_ms > 0) {
        signal_tree(SIGTERM);
        phase = ENDING;
        phase_deadline = monotonic_ms() + grace_ms;
    } else {
        phase = KILLING;
        signal_tree(SIGKILL);
    }
}

static void breach(const char *limit) {
    if (limit_hit) return;
    limit_hit = limit;
    end_command(0);
}

// Live processes and threads, the CPU time of everything the command ran (live processes with what
// they reaped, plus what the supervisor reaped) and the private memory of the live processes.
static void check_limits(void) {
    if (phase != RUNNING) return;
    collect_tree();
    struct usage usage = { 0, 0, 0 };
    for (int i = 0; i < tree_size; i++) read_usage(tree[i], &usage);
    tasks_at_count = usage.tasks;
    new_tasks_since_count = 0;
    struct rusage reaped;
    long long reaped_us = 0;
    if (getrusage(RUSAGE_CHILDREN, &reaped) == 0) {
        reaped_us = (long long)reaped.ru_utime.tv_sec * 1000000 + reaped.ru_utime.tv_usec +
            (long long)reaped.ru_stime.tv_sec * 1000000 + reaped.ru_stime.tv_usec;
    }
    long long cpu_us = usage.cpu_ticks * (1000000 / clock_ticks) + reaped_us;
    if (cfg.max_procs && (unsigned long long)usage.tasks > cfg.max_procs) breach("procs");
    else if (cfg.max_cpu_sec && (unsigned long long)cpu_us > cfg.max_cpu_sec * 1000000ULL) breach("cpu");
    else if (cfg.max_mem_bytes && (unsigned long long)usage.anon_kib * 1024ULL > cfg.max_mem_bytes) breach("memory");
}

// A new process or thread: counted at once, so a burst cannot outrun the periodic check.
static void note_new_task(void) {
    if (!cfg.max_procs || phase != RUNNING) return;
    new_tasks_since_count++;
    if ((unsigned long long)(tasks_at_count + new_tasks_since_count) <= cfg.max_procs) return;
    check_limits();
}

static void resume(pid_t tid, int signal) {
    ptrace(PTRACE_CONT, tid, 0, (void *)(long)signal);
}

static void handle_stop(pid_t tid, int status) {
    int signal = WSTOPSIG(status);
    int event = (unsigned)status >> 16;
    if (signal == SIGTRAP && event) {
        if (event == PTRACE_EVENT_SECCOMP) serve_seccomp_stop(tid);
        else if (event == PTRACE_EVENT_FORK || event == PTRACE_EVENT_VFORK || event == PTRACE_EVENT_CLONE) note_new_task();
        resume(tid, 0);
        return;
    }
    if (signal == SIGSTOP) {
        // The first stop of a new task, or a stop request: a sandboxed process is never kept stopped.
        resume(tid, 0);
        return;
    }
    siginfo_t info;
    if (ptrace(PTRACE_GETSIGINFO, tid, 0, &info) < 0) {
        resume(tid, 0);  // a group stop
        return;
    }
    // A process passed RLIMIT_CPU or RLIMIT_FSIZE: the whole command ends, as for the supervisor's own limits.
    // Also when the process ignores the signal: a traced task reports it before the handler is looked at.
    if (signal == SIGXCPU) breach("cpu");
    else if (signal == SIGXFSZ) breach("fsize");
    resume(tid, signal);
}

// ---- Output relay -----------------------------------------------------------------------------

static int job_log, output_error;

// Keep a partially written chunk across poll rounds so backpressure never stalls supervision.
struct pending_output {
    char data[65536];
    ssize_t size, offset;
};
static struct pending_output pending[3];

static int sink(int stream) {
    return job_log ? STDOUT_FILENO : stream; // stderr stays available for the supervisor's report.
}

static struct pollfd relay_fd(int from, int stream) {
    if (pending[stream].size) return (struct pollfd){ .fd = sink(stream), .events = POLLOUT };
    return (struct pollfd){ .fd = from, .events = POLLIN };
}

// 0: end of input, 1: consumed a chunk, 2: retry when ready.
static int relay(int from, int stream) {
    struct pending_output *p = &pending[stream];
    if (!p->size) {
        ssize_t got = read(from, p->data, sizeof p->data);
        if (got < 0) return errno == EINTR || errno == EAGAIN ? 2 : 0;
        if (!got) return 0;
        p->size = got;
        p->offset = 0;
    }
    while (p->offset < p->size) {
        ssize_t wrote = write(sink(stream), p->data + p->offset, (size_t)(p->size - p->offset));
        if (wrote <= 0) {
            if (wrote < 0 && errno == EINTR) continue;
            if (wrote < 0 && errno == EAGAIN) return 2;
            if (!output_error) output_error = wrote ? errno : EIO;
            break; // keep draining and supervising
        }
        p->offset += wrote;
    }
    p->size = 0;
    return 1;
}

// ---- The confined child -----------------------------------------------------------------------

static void run_child(int out, int err, int abi, int proc_visible) {
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    signal(SIGPIPE, SIG_DFL);
    if (dup2(out, STDOUT_FILENO) < 0 || dup2(err, STDERR_FILENO) < 0) fail("Sandbox cannot connect the output");
    if (!cfg.exec_argv) {
        // A shell command reads nothing: its standard input is /dev/null whatever the launcher was given. Only
        // `--exec` keeps it, for a stdio MCP server's requests (DU-82).
        int none = open("/dev/null", O_RDONLY);
        if (none < 0) fail("Sandbox cannot detach the input");
        if (dup2(none, STDIN_FILENO) < 0) fail("Sandbox cannot detach the input");
        if (none > STDERR_FILENO) close(none);
    }
    if (syscall(SYS_close_range, 3U, ~0U, 0) < 0) fail("Sandbox cannot isolate the child process");
    // A session of its own: the command's process groups never include the service.
    if (setsid() < 0) fail("Sandbox cannot start a session");
    // No core dumps, for owners and members alike: a crashing runtime would otherwise leave multi-GiB core files in the
    // workspace. Soft and hard limit 0, so nothing the command runs can raise it again; a failure ends the command.
    struct rlimit no_core = { 0, 0 };
    if (setrlimit(RLIMIT_CORE, &no_core) < 0) fail("Sandbox cannot disable core dumps");
    if (cfg.fsize) {
        struct rlimit limit = { cfg.fsize, cfg.fsize };
        if (setrlimit(RLIMIT_FSIZE, &limit) < 0) fail("Sandbox cannot cap file size");
    }
    if (cfg.max_cpu_sec) {
        // A backstop per process; the supervisor counts the whole command.
        struct rlimit limit = { cfg.max_cpu_sec, cfg.max_cpu_sec + 5 };
        if (setrlimit(RLIMIT_CPU, &limit) < 0) fail("Sandbox cannot cap CPU time");
    }
    if (cfg.data_limit) {
        struct rlimit limit = { cfg.data_limit, cfg.data_limit };
        if (setrlimit(RLIMIT_DATA, &limit) < 0) fail("Sandbox cannot cap memory");
    }
    if (setpriority(PRIO_PROCESS, 0, cfg.nice) < 0) fail("Sandbox cannot lower its priority");
    if (ptrace(PTRACE_TRACEME, 0, 0, 0) < 0) fail("Sandbox cannot start its supervisor");
    raise(SIGSTOP);  // the supervisor sets its tracing options before anything else runs
    confine_files(abi, proc_visible);
    restrict_syscalls(abi);
    if (cfg.exec_argv) {
        // Standard input stays connected: a stdio MCP server reads its requests there (DU-82).
        execv(cfg.exec_argv[0], cfg.exec_argv);
        fail("Sandbox could not start the program");
    }
    execl("/bin/sh", "sh", "-c", cfg.command, (char *)NULL);
    fail("Sandbox could not start the shell");
}

// ---- Arguments --------------------------------------------------------------------------------

static unsigned long long number(const char *value) {
    char *end;
    errno = 0;
    unsigned long long parsed = strtoull(value, &end, 10);
    if (errno || end == value || *end) fail_usage("Sandbox launcher: invalid number");
    return parsed;
}

static void parse_arguments(int argc, char **argv) {
    int i = 1;
    for (; i < argc; i++) {
        const char *arg = argv[i];
        if (strcmp(arg, "--") == 0) { i++; break; }
        if (strcmp(arg, "--job-log") == 0) { job_log = 1; continue; }
        if (strcmp(arg, "--owner") == 0) { cfg.owner = 1; continue; }
        if (strcmp(arg, "--toolbox-writable") == 0) { cfg.toolbox_writable = 1; continue; }
        if (strcmp(arg, "--exec") == 0) { cfg.exec_mode = 1; continue; }
        if (i + 1 >= argc) fail_usage("Sandbox launcher: missing value");
        const char *value = argv[++i];
        if (strcmp(arg, "--workspace") == 0) cfg.workspace = value;
        else if (strcmp(arg, "--mount") == 0) cfg.mount = *value ? value : NULL;
        else if (strcmp(arg, "--toolbox") == 0) cfg.toolbox = *value ? value : NULL;
        else if (strcmp(arg, "--skills-dir") == 0) cfg.skills = *value ? value : NULL;
        else if (strcmp(arg, "--data") == 0) cfg.data = value;
        else if (strcmp(arg, "--net") == 0) {
            if (strcmp(value, "offline") == 0) cfg.net = NET_OFFLINE;
            else if (strcmp(value, "direct") == 0) cfg.net = NET_DIRECT;
            else if (strncmp(value, "proxy:", 6) == 0) {
                cfg.net = NET_PROXY;
                unsigned long long port = number(value + 6);
                if (port == 0 || port > 65535) fail_usage("Sandbox launcher: invalid proxy port");
                cfg.proxy_port = (unsigned)port;
            } else fail_usage("Sandbox launcher: invalid network mode");
        }
        else if (strcmp(arg, "--fsize") == 0) cfg.fsize = number(value);
        else if (strcmp(arg, "--nice") == 0) {
            unsigned long long nice = number(value);
            if (nice > 19) fail_usage("Sandbox launcher: invalid priority");
            cfg.nice = (int)nice;
        }
        else if (strcmp(arg, "--max-procs") == 0) cfg.max_procs = number(value);
        else if (strcmp(arg, "--max-cpu") == 0) cfg.max_cpu_sec = number(value);
        else if (strcmp(arg, "--max-mem") == 0) cfg.max_mem_bytes = number(value);
        else if (strcmp(arg, "--data-limit") == 0) cfg.data_limit = number(value);
        else fail_usage("Sandbox launcher: unknown option");
    }
    if (cfg.exec_mode) {
        // A program and its arguments; the program is named by an absolute path (no search, no shell).
        if (i >= argc) fail_usage("Sandbox launcher: expected a program after --");
        if (argv[i][0] != '/') fail_usage("Sandbox launcher: the program must be an absolute path");
        cfg.exec_argv = &argv[i];
    } else {
        if (i != argc - 1) fail_usage("Sandbox launcher: expected exactly one command after --");
        cfg.command = argv[i];
    }
    if (!cfg.workspace || !cfg.data) fail_usage("Sandbox launcher: --workspace and --data are required");
    if (cfg.toolbox_writable && !cfg.owner) fail_usage("Sandbox launcher: only an owner writes the toolbox");
    if (cfg.mount && !cfg.owner) fail_usage("Sandbox launcher: only an owner uses the external workspace");
    // The skills directory is never inside, or around, a directory the command may write.
    if (cfg.skills && (contains(cfg.skills, cfg.workspace) || contains(cfg.workspace, cfg.skills) ||
            (cfg.mount && (contains(cfg.skills, cfg.mount) || contains(cfg.mount, cfg.skills))) ||
            (cfg.toolbox && (contains(cfg.skills, cfg.toolbox) || contains(cfg.toolbox, cfg.skills)))))
        fail_usage("Sandbox launcher: the skills directory overlaps a writable directory");
}

static int probe(void) {
    int abi = landlock_abi();
    if (abi < 0) abi = 0;
    printf("{\"version\":%d,\"landlockAbi\":%d,\"procVisible\":%s,\"proxyKernelEnforced\":%s,\"signalScope\":%s}\n",
        PROTOCOL_VERSION, abi, abi >= 1 && proc_protected() ? "true" : "false", abi >= 4 ? "true" : "false",
        abi >= 6 ? "true" : "false");
    return 0;
}

// ---- The supervisor ---------------------------------------------------------------------------

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--probe") == 0) return probe();
    parse_arguments(argc, argv);
    char report[80] = "";
    const char *token = getenv(REPORT_ENV);
    if (token && strlen(token) < sizeof report) strcpy(report, token);
    unsetenv(REPORT_ENV);
    clock_ticks = sysconf(_SC_CLK_TCK);
    if (clock_ticks <= 0) clock_ticks = 100;

    if (setpgid(0, 0) < 0 || syscall(SYS_close_range, 3U, ~0U, 0) < 0) fail("Sandbox cannot isolate the child process");
    // The supervisor never dumps core either (the command's own limit is set again in the child).
    struct rlimit no_core = { 0, 0 };
    if (setrlimit(RLIMIT_CORE, &no_core) < 0) fail("Sandbox cannot disable core dumps");
    int abi = landlock_abi();
    if (abi < 1) {
        errno = ENOTSUP;
        fail("Sandbox requires Linux Landlock");
    }
    int proc_visible = proc_protected();
    if (prctl(PR_SET_CHILD_SUBREAPER, 1) < 0) fail("Sandbox cannot adopt the command's processes");
    add_root(cfg.workspace);
    if (cfg.mount) add_root(cfg.mount);
    if (cfg.toolbox && cfg.toolbox_writable) add_root(cfg.toolbox);
    if (cfg.owner && access("/dev/shm", F_OK) == 0) add_root("/dev/shm");

    sigset_t handled;
    sigemptyset(&handled);
    sigaddset(&handled, SIGCHLD);
    sigaddset(&handled, SIGTERM);
    sigaddset(&handled, SIGINT);
    sigaddset(&handled, SIGHUP);
    sigaddset(&handled, SIGPIPE);
    if (sigprocmask(SIG_BLOCK, &handled, NULL) < 0) fail("Sandbox cannot handle signals");
    sigdelset(&handled, SIGPIPE);
    int signals = signalfd(-1, &handled, SFD_CLOEXEC | SFD_NONBLOCK);
    if (signals < 0) fail("Sandbox cannot handle signals");

    int out[2], err[2];
    if (pipe2(out, O_CLOEXEC) < 0 || pipe2(err, O_CLOEXEC) < 0) fail("Sandbox cannot create output pipes");
    // Only the supervisor's read ends are non-blocking; the command writes to ordinary pipes.
    if (fcntl(out[0], F_SETFL, O_NONBLOCK) < 0 || fcntl(err[0], F_SETFL, O_NONBLOCK) < 0)
        fail("Sandbox cannot create output pipes");
    pid_t child = fork();
    if (child < 0) fail("Sandbox cannot start the command");
    if (child == 0) run_child(out[1], err[1], abi, proc_visible);
    close(out[1]);
    close(err[1]);

    int status;
    if (waitpid(child, &status, __WALL) < 0) fail("Sandbox lost the command");
    if (!WIFSTOPPED(status)) {
        // Setup failed before tracing started; pass its message and status on.
        while (relay(err[0], STDERR_FILENO) == 1) {}
        while (relay(out[0], STDOUT_FILENO) == 1) {}
        return WIFEXITED(status) ? WEXITSTATUS(status) : 125;
    }
    long options = PTRACE_O_TRACESECCOMP | PTRACE_O_TRACEFORK | PTRACE_O_TRACEVFORK | PTRACE_O_TRACECLONE |
        PTRACE_O_TRACEEXEC | PTRACE_O_EXITKILL;
    if (ptrace(PTRACE_SETOPTIONS, child, 0, (void *)options) < 0) {
        kill(child, SIGKILL);
        fail("Sandbox cannot supervise the command");
    }
    resume(child, 0);

    int main_status = -1;
    int out_open = 1, err_open = 1;
    long long next_check = monotonic_ms() + 100;
    long long drain_deadline = 0;
    for (;;) {
        struct pollfd fds[3] = {
            { .fd = signals, .events = POLLIN },
            relay_fd(out_open ? out[0] : -1, STDOUT_FILENO),
            relay_fd(err_open ? err[0] : -1, STDERR_FILENO),
        };
        poll(fds, 3, phase == KILLING ? 10 : 50);
        struct signalfd_siginfo info;
        while (read(signals, &info, sizeof info) == sizeof info) {
            // Stopped by the runner (time limit, cancellation): end everything, gently first.
            if (info.ssi_signo != SIGCHLD) end_command(500);
        }
        int no_children = 0;
        for (;;) {
            pid_t pid = waitpid(-1, &status, __WALL | WNOHANG);
            if (pid < 0) {
                no_children = errno == ECHILD;
                break;
            }
            if (pid == 0) break;
            if (WIFSTOPPED(status)) {
                handle_stop(pid, status);
            } else if (pid == child && main_status < 0) {
                main_status = status;
                // The command has ended: whatever it left behind is ended too.
                end_command(200);
            }
        }
        // One read per stream and round, so that a flood of output never delays the tracees' stops.
        if (fds[1].revents) out_open = relay(out[0], STDOUT_FILENO) != 0;
        if (fds[2].revents) err_open = relay(err[0], STDERR_FILENO) != 0;

        long long now = monotonic_ms();
        if (phase == RUNNING && now >= next_check) {
            check_limits();
            next_check = now + 100;
        }
        if (phase == ENDING && now >= phase_deadline) end_command(0);
        if (phase == KILLING) signal_tree(SIGKILL);
        if (main_status >= 0 && no_children) {
            if (!out_open && !err_open) break;
            // Every process is gone; something outside may still hold a pipe. Do not wait for it long.
            if (!drain_deadline) drain_deadline = now + 500;
            else if (now >= drain_deadline) break;
        }
    }
    while (out_open && relay(out[0], STDOUT_FILENO) == 1) {}
    while (err_open && relay(err[0], STDERR_FILENO) == 1) {}
    if (!output_error && (pending[STDOUT_FILENO].size || pending[STDERR_FILENO].size)) output_error = EAGAIN;
    if (output_error) {
        dprintf(STDERR_FILENO, "\n%s output-error=%d\n", report, output_error);
        return 125;
    }
    if (report[0] && limit_hit) dprintf(STDERR_FILENO, "\n%s limit=%s\n", report, limit_hit);
    // A command ended for a limit never reports success, also when its shell had already exited 0.
    if (limit_hit && WIFEXITED(main_status) && WEXITSTATUS(main_status) == 0) return 128 + SIGKILL;
    if (WIFEXITED(main_status)) return WEXITSTATUS(main_status);
    if (WIFSIGNALED(main_status)) return 128 + WTERMSIG(main_status);
    return 125;
}
