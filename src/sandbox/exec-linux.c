// Enter the sandbox before evaluating the shell command. Any setup error prevents execution.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/sched.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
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
#define LL_ABSTRACT_SOCKET (1ULL << 0)
#define LL_SIGNAL (1ULL << 1)

static void fail(const char *message) {
    perror(message);
    _exit(125);
}

static int contains(const char *parent, const char *path) {
    size_t length = strlen(parent);
    return strcmp(parent, "/") == 0 ||
        (strncmp(parent, path, length) == 0 && (path[length] == '/' || path[length] == '\0'));
}

static void allow_path(int rules, const char *path, uint64_t access, const char *private_data) {
    struct stat info;
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) {
        if (private_data && errno == ENOENT) return;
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

#define DENY_IF(call, condition) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##call, (condition) ? 0 : 1, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define DENY(call) DENY_IF(call, 1)

// Before ABI 3, Landlock mediates writes on open but does not cover truncation by itself.
#define REQUIRE_WRITE_FOR_TRUNCATION(call, arg) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##call, abi < 3 ? 0 : 6, 6), \
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[arg])), \
    BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, O_TRUNC, 0, 4), \
    BPF_STMT(BPF_ALU | BPF_AND | BPF_K, O_ACCMODE), \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, O_RDONLY, 1, 0), \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, O_ACCMODE, 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM), \
    BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr))

static void restrict_syscalls(int network, int abi) {
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SANDBOX_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),  // Alternate x86 ABI.
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        DENY(ptrace), DENY(process_vm_readv), DENY(process_vm_writev), DENY(pidfd_getfd),
        DENY(io_uring_setup), DENY(keyctl), DENY(add_key), DENY(request_key),
        DENY(setpgid), DENY(setsid), DENY(mount), DENY(unshare), DENY(setns),
        DENY(open_tree), DENY(move_mount), DENY(fsopen), DENY(fsconfig), DENY(fsmount), DENY(mount_setattr),
        DENY(process_madvise), DENY(process_mrelease), DENY(setpriority),
        DENY_IF(truncate, abi < 3),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_openat2, abi < 3 ? 0 : 1, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
#ifdef SYS_open
        REQUIRE_WRITE_FOR_TRUNCATION(open, 1),
#endif
        REQUIRE_WRITE_FOR_TRUNCATION(openat, 2),
        // Older kernels cannot scope signals to descendants of this sandbox.
        DENY_IF(kill, abi < 6), DENY_IF(tkill, abi < 6), DENY_IF(tgkill, abi < 6),
        DENY_IF(pidfd_send_signal, abi < 6), DENY_IF(rt_sigqueueinfo, abi < 6), DENY_IF(rt_tgsigqueueinfo, abi < 6),
        DENY(fchmodat), DENY(fchownat), DENY(utimensat), DENY(setxattr), DENY(lsetxattr),
        DENY(removexattr), DENY(lremovexattr),
#ifdef SYS_chmod
        DENY(chmod), DENY(chown), DENY(lchown), DENY(utime), DENY(utimes), DENY(futimesat),
#endif
#ifdef SYS_fchmodat2
        DENY(fchmodat2),
#else
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 452, 0, 1),  // fchmodat2 on both supported architectures.
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
#endif
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWNET |
            CLONE_NEWIPC | CLONE_NEWCGROUP | CLONE_NEWUTS, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_prlimit64, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0),  // Query or change limits only for the current process.
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        DENY_IF(socket, !network),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, abi < 6 ? 0 : 3, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 0, 1),  // Older kernels cannot scope abstract Unix sockets.
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = { .len = sizeof(filter) / sizeof(filter[0]), .filter = filter };
    if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) < 0) fail("Sandbox cannot install syscall restrictions");
}

int main(int argc, char **argv) {
    if (argc != 7) return 125;
    const char *workspace = argv[1], *mount = argv[2], *data = argv[3], *command = argv[6];
    unsigned long long max_file_bytes = strtoull(argv[5], NULL, 10);
    if (setpgid(0, 0) < 0 || syscall(SYS_close_range, 3U, ~0U, 0) < 0) fail("Sandbox cannot isolate the child process");
    if (max_file_bytes) {
        struct rlimit limit = { .rlim_cur = max_file_bytes, .rlim_max = max_file_bytes };
        if (setrlimit(RLIMIT_FSIZE, &limit) < 0) fail("Sandbox cannot cap file size");
    }
    int abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 1) {
        errno = ENOTSUP;
        fail("Sandbox requires Linux Landlock");
    }
    const uint64_t read = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    const uint64_t workspace_access = read | LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE |
        LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR |
        LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_SYM |
        (abi >= 2 ? LANDLOCK_ACCESS_FS_REFER : 0) | (abi >= 3 ? LL_TRUNCATE : 0);
    struct ruleset_policy { uint64_t fs, net, scoped; } policy = {
        .fs = workspace_access | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
            LANDLOCK_ACCESS_FS_MAKE_SOCK | (abi >= 5 ? LL_DEVICE_IOCTL : 0),
        .scoped = abi >= 6 ? LL_ABSTRACT_SOCKET | LL_SIGNAL : 0,
    };
    size_t policy_size = sizeof(policy);
    if (abi < 4) policy_size = offsetof(struct ruleset_policy, net);
    else if (abi < 6) policy_size = offsetof(struct ruleset_policy, scoped);
    int rules = syscall(SYS_landlock_create_ruleset, &policy, policy_size, 0);
    if (rules < 0) fail("Sandbox cannot create a Landlock ruleset");
    const char *runtime_paths[] = { "/bin", "/lib", "/lib64", "/usr/bin", "/usr/lib", "/usr/lib64",
        "/usr/local/bin", "/usr/local/lib", "/usr/share", "/etc/ld.so.cache", "/etc/localtime",
        "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/resolv.conf", "/etc/hosts",
        "/etc/ssl/certs", "/etc/ssl/openssl.cnf", "/dev/urandom", "/dev/random" };
    for (size_t i = 0; i < sizeof(runtime_paths) / sizeof(runtime_paths[0]); i++)
        allow_path(rules, runtime_paths[i], read | LANDLOCK_ACCESS_FS_EXECUTE, data);
    allow_path(rules, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE, data);
    // Bun needs its memory map. Grant it only for the PID preserved by `exec bun`.
    allow_path(rules, "/proc/self/maps", LANDLOCK_ACCESS_FS_READ_FILE, data);
    allow_path(rules, workspace, workspace_access, NULL);
    if (*mount) allow_path(rules, mount, workspace_access, NULL);
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 || syscall(SYS_landlock_restrict_self, rules, 0) < 0)
        fail("Sandbox cannot enforce the Landlock ruleset");
    close(rules);
    restrict_syscalls(strcmp(argv[4], "network") == 0, abi);
    execl("/bin/sh", "sh", "-c", command, (char *)NULL);
    fail("Sandbox could not start the shell");
}
