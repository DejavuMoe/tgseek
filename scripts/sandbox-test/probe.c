// Kernel probes for the sandbox work of v0.6.6 (docs/roadmap.md §1.3 P1–P4, §1.4 SB-0).
// Runs inside the hardened container as the service user and prints one JSON object:
// the Landlock ABI, whether a seccomp user-notification supervisor or, failing that, a
// ptrace supervisor answering SECCOMP_RET_TRACE can serve mode changes (P1), whether
// PR_SET_CHILD_SUBREAPER adopts a detached grandchild (P2), whether Landlock TCP rules
// confine connect() (P3), and how RLIMIT_NPROC / RLIMIT_CPU / setpriority behave (P4).
// Nothing here is part of the product; it only measures what the kernel allows.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/ptrace.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/user.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef SYS_landlock_create_ruleset
#define SYS_landlock_create_ruleset 444
#define SYS_landlock_add_rule 445
#define SYS_landlock_restrict_self 446
#endif
#define LL_CREATE_RULESET_VERSION (1U << 0)
#define LL_RULE_PATH_BENEATH 1
#define LL_RULE_NET_PORT 2
#define LL_FS_READ_FILE (1ULL << 2)
#define LL_FS_READ_DIR (1ULL << 3)
#define LL_FS_WRITE_FILE (1ULL << 1)
#define LL_FS_MAKE_REG (1ULL << 8)
#define LL_NET_BIND_TCP (1ULL << 0)
#define LL_NET_CONNECT_TCP (1ULL << 1)

struct ll_ruleset_attr { uint64_t fs, net, scoped; };
struct __attribute__((packed)) ll_path_beneath { uint64_t allowed_access; int32_t parent_fd; };
struct ll_net_port { uint64_t allowed_access; uint64_t port; };

static int landlock_abi(void) {
    return (int)syscall(SYS_landlock_create_ruleset, NULL, 0, LL_CREATE_RULESET_VERSION);
}

static void json_str(const char *key, const char *value, int comma) {
    printf("\"%s\":\"", key);
    for (const char *p = value; *p; p++) {
        if (*p == '"' || *p == '\\') putchar('\\');
        if ((unsigned char)*p < 0x20) { printf("\\u%04x", *p); continue; }
        putchar(*p);
    }
    printf("\"%s", comma ? "," : "");
}

static const char *err_name(int e) {
    static char buf[64];
    if (e == 0) return "ok";
    snprintf(buf, sizeof buf, "%s(%d)", strerrorname_np(e) ? strerrorname_np(e) : "E?", e);
    return buf;
}

static void read_first_line(const char *path, char *out, size_t size) {
    out[0] = '\0';
    FILE *f = fopen(path, "r");
    if (!f) { snprintf(out, size, "unreadable: %s", err_name(errno)); return; }
    if (fgets(out, (int)size, f)) out[strcspn(out, "\n")] = '\0';
    fclose(f);
}

static long status_field(pid_t pid, const char *field) {
    char path[64], line[256];
    snprintf(path, sizeof path, "/proc/%d/status", pid);
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    long value = -1;
    size_t length = strlen(field);
    while (fgets(line, sizeof line, f))
        if (strncmp(line, field, length) == 0 && line[length] == ':') { value = strtol(line + length + 1, NULL, 10); break; }
    fclose(f);
    return value;
}

// ---- P1: seccomp user notification -------------------------------------------------

static int send_fd(int sock, int fd) {
    char data = 'F';
    struct iovec iov = { .iov_base = &data, .iov_len = 1 };
    union { struct cmsghdr h; char buf[CMSG_SPACE(sizeof(int))]; } control;
    memset(&control, 0, sizeof control);
    struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1, .msg_control = control.buf, .msg_controllen = sizeof control.buf };
    struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
    c->cmsg_level = SOL_SOCKET;
    c->cmsg_type = SCM_RIGHTS;
    c->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(c), &fd, sizeof(int));
    return sendmsg(sock, &msg, 0) < 0 ? -1 : 0;
}

static int recv_fd(int sock) {
    char data;
    struct iovec iov = { .iov_base = &data, .iov_len = 1 };
    union { struct cmsghdr h; char buf[CMSG_SPACE(sizeof(int))]; } control;
    struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1, .msg_control = control.buf, .msg_controllen = sizeof control.buf };
    if (recvmsg(sock, &msg, 0) <= 0) return -1;
    struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
    if (!c || c->cmsg_type != SCM_RIGHTS) return -1;
    int fd;
    memcpy(&fd, CMSG_DATA(c), sizeof(int));
    return fd;
}

#define NOTIFY(nr) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, nr, 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF)

static const char *UN_DIR = "/tmp/sb0-unotify";

static int path_inside(const char *path, const char *dir) {
    size_t n = strlen(dir);
    return strncmp(path, dir, n) == 0 && path[n] == '/' && !strstr(path, "/../");
}

static void probe_unotify(void) {
    char in_dir[128], in_file[160], out_file[160];
    snprintf(in_dir, sizeof in_dir, "%s/in", UN_DIR);
    snprintf(in_file, sizeof in_file, "%s/in/f", UN_DIR);
    snprintf(out_file, sizeof out_file, "%s/out", UN_DIR);
    mkdir(UN_DIR, 0700);
    mkdir(in_dir, 0700);
    close(open(in_file, O_CREAT | O_WRONLY, 0600));
    close(open(out_file, O_CREAT | O_WRONLY, 0600));
    chmod(in_file, 0600);
    chmod(out_file, 0600);

    int sv[2], results[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) < 0 || pipe(results) < 0) { printf("\"unotify\":{\"error\":\"setup\"},"); return; }
    pid_t pid = fork();
    if (pid == 0) {
        close(sv[0]);
        close(results[0]);
        // Like the launcher: Landlock first (workspace = in_dir), then the syscall filter.
        int abi = landlock_abi();
        int landlocked = 0;
        if (abi >= 1) {
            struct ll_ruleset_attr attr = { .fs = LL_FS_READ_FILE | LL_FS_READ_DIR | LL_FS_WRITE_FILE | LL_FS_MAKE_REG };
            int rules = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof(uint64_t), 0);
            int dir = open(in_dir, O_PATH | O_CLOEXEC);
            struct ll_path_beneath rule = { .allowed_access = attr.fs, .parent_fd = dir };
            if (rules >= 0 && dir >= 0 && syscall(SYS_landlock_add_rule, rules, LL_RULE_PATH_BENEATH, &rule, 0) == 0 &&
                prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0 && syscall(SYS_landlock_restrict_self, rules, 0) == 0) landlocked = 1;
        }
        struct sock_filter filter[] = {
            BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
            NOTIFY(SYS_fchmodat), NOTIFY(452 /* fchmodat2 */), NOTIFY(SYS_utimensat),
#ifdef SYS_chmod
            NOTIFY(SYS_chmod),
#endif
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        };
        struct sock_fprog prog = { .len = sizeof filter / sizeof filter[0], .filter = filter };
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
        int listener = (int)syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, &prog);
        int install_errno = listener < 0 ? errno : 0;
        int r[6] = { landlocked, install_errno, -1, -1, -1, -1 };
        if (listener < 0) { (void)!write(results[1], r, sizeof r); _exit(2); }
        if (send_fd(sv[1], listener) < 0) _exit(3);
        close(listener);
        // 1: inside the workspace (supervisor performs it); 2: outside (supervisor refuses);
        // 3: utimensat inside (supervisor answers CONTINUE); 4: set-user-id requested (supervisor drops it).
        r[2] = chmod(in_file, 0755) == 0 ? 0 : errno;
        r[3] = chmod(out_file, 0755) == 0 ? 0 : errno;
        struct timespec ts[2] = { { .tv_sec = 1577836800 }, { .tv_sec = 1577836800 } };
        r[4] = utimensat(AT_FDCWD, in_file, ts, 0) == 0 ? 0 : errno;
        r[5] = chmod(in_file, 04755) == 0 ? 0 : errno;
        (void)!write(results[1], r, sizeof r);
        _exit(0);
    }
    close(sv[1]);
    close(results[1]);
    int listener = recv_fd(sv[0]);
    int handled = 0, mem_reads = 0, vm_reads = 0, id_valid = 0, performed = 0, refused = 0, continued = 0;
    int mem_errno = 0, vm_errno = 0, recv_errno = 0;
    if (listener >= 0) {
        for (;;) {
            struct pollfd p = { .fd = listener, .events = POLLIN };
            int ready = poll(&p, 1, 3000);
            if (ready <= 0 || (p.revents & (POLLHUP | POLLERR)) ) break;
            struct seccomp_notif req;
            struct seccomp_notif_resp resp;
            memset(&req, 0, sizeof req);
            memset(&resp, 0, sizeof resp);
            if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &req) < 0) { recv_errno = errno; break; }
            handled++;
            int nr = req.data.nr;
            uint64_t addr = nr == SYS_fchmodat || nr == 452 || nr == SYS_utimensat ? req.data.args[1] : req.data.args[0];
            uint64_t mode = nr == SYS_fchmodat || nr == 452 ? req.data.args[2] : req.data.args[1];
            char path[4096] = "";
            char mem[64];
            snprintf(mem, sizeof mem, "/proc/%d/mem", req.pid);
            int mfd = open(mem, O_RDONLY | O_CLOEXEC);
            if (mfd >= 0 && pread(mfd, path, sizeof path - 1, (off_t)addr) > 0) mem_reads++;
            else mem_errno = errno;
            if (mfd >= 0) close(mfd);
            char copy[4096] = "";
            struct iovec local = { copy, sizeof copy - 1 }, remote = { (void *)(uintptr_t)addr, sizeof copy - 1 };
            if (process_vm_readv(req.pid, &local, 1, &remote, 1, 0) > 0) vm_reads++;
            else vm_errno = errno;
            path[sizeof path - 1] = '\0';
            // The notification must still be live after reading the target's memory.
            if (ioctl(listener, SECCOMP_IOCTL_NOTIF_ID_VALID, &req.id) == 0) id_valid++;
            resp.id = req.id;
            if (!path_inside(path, in_dir)) {
                resp.error = -EPERM;
                refused++;
            } else if (nr == SYS_utimensat) {
                resp.flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
                continued++;
            } else {
                // Perform it for the target: no set-user-id / set-group-id / sticky bits.
                int dir = open(in_dir, O_PATH | O_DIRECTORY | O_CLOEXEC);
                const char *leaf = path + strlen(in_dir) + 1;
                int rc = fchmodat(dir, leaf, (mode_t)(mode & 0777), AT_SYMLINK_NOFOLLOW);
                if (rc < 0 && errno == EOPNOTSUPP) rc = fchmodat(dir, leaf, (mode_t)(mode & 0777), 0);
                resp.error = rc == 0 ? 0 : -errno;
                close(dir);
                performed++;
            }
            if (ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &resp) < 0) break;
        }
    }
    int r[6] = { 0, -1, -1, -1, -1, -1 };
    ssize_t got = read(results[0], r, sizeof r);
    int status = 0;
    waitpid(pid, &status, 0);
    struct stat in_st, out_st;
    stat(in_file, &in_st);
    stat(out_file, &out_st);
    printf("\"unotify\":{\"listenerInstalled\":%s,", listener >= 0 ? "true" : "false");
    json_str("installError", err_name(r[1] < 0 ? 0 : r[1]), 1);
    printf("\"childLandlocked\":%s,\"notifications\":%d,\"procMemReads\":%d,\"processVmReadv\":%d,\"idValidAfterRead\":%d,"
        "\"performedBySupervisor\":%d,\"refused\":%d,\"continued\":%d,",
        got == sizeof r && r[0] ? "true" : "false", handled, mem_reads, vm_reads, id_valid, performed, refused, continued);
    json_str("procMemError", err_name(mem_errno), 1);
    json_str("processVmReadvError", err_name(vm_errno), 1);
    json_str("recvError", err_name(recv_errno), 1);
    json_str("chmodInside", err_name(r[2] < 0 ? 0 : r[2]), 1);
    json_str("chmodOutside", err_name(r[3] < 0 ? 0 : r[3]), 1);
    json_str("utimensatInsideContinue", err_name(r[4] < 0 ? 0 : r[4]), 1);
    json_str("chmodSetuidInside", err_name(r[5] < 0 ? 0 : r[5]), 1);
    printf("\"insideModeAfter\":\"%o\",\"insideMtimeAfter\":%lld,\"outsideModeAfter\":\"%o\",\"childExit\":%d},",
        in_st.st_mode & 07777, (long long)in_st.st_mtime, out_st.st_mode & 07777, WIFEXITED(status) ? WEXITSTATUS(status) : -1);
    if (listener >= 0) close(listener);
}

// ---- P1 fallback: a ptrace supervisor answering SECCOMP_RET_TRACE --------------------

#if defined(__x86_64__)
static void probe_seccomp_trace(void) {
    const char *dir = "/tmp/sb0-trace", *in_dir = "/tmp/sb0-trace/in";
    const char *in_file = "/tmp/sb0-trace/in/f", *out_file = "/tmp/sb0-trace/out";
    mkdir(dir, 0700);
    mkdir(in_dir, 0700);
    close(open(in_file, O_CREAT | O_WRONLY, 0600));
    close(open(out_file, O_CREAT | O_WRONLY, 0600));
    chmod(in_file, 0600);
    chmod(out_file, 0600);
    int results[2];
    if (pipe(results) < 0) return;
    pid_t pid = fork();
    if (pid == 0) {
        close(results[0]);
        if (ptrace(PTRACE_TRACEME, 0, 0, 0) < 0) _exit(10);
        raise(SIGSTOP);
        struct sock_filter filter[] = {
            BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_fchmodat, 3, 0),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_chmod, 2, 0),
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_utimensat, 1, 0),
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
            BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRACE),
        };
        struct sock_fprog prog = { .len = sizeof filter / sizeof filter[0], .filter = filter };
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
        if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) < 0) _exit(11);
        int r[4];
        r[0] = chmod(in_file, 0755) == 0 ? 0 : errno;
        r[1] = chmod(out_file, 0755) == 0 ? 0 : errno;
        struct timespec ts[2] = { { .tv_sec = 1577836800 }, { .tv_sec = 1577836800 } };
        r[2] = utimensat(AT_FDCWD, in_file, ts, 0) == 0 ? 0 : errno;
        r[3] = chmod(in_file, 04755) == 0 ? 0 : errno;
        (void)!write(results[1], r, sizeof r);
        _exit(0);
    }
    close(results[1]);
    int status = 0, stops = 0, performed = 0, refused = 0, passed = 0, setopt = -1;
    waitpid(pid, &status, 0);
    if (WIFSTOPPED(status)) {
        setopt = ptrace(PTRACE_SETOPTIONS, pid, 0, PTRACE_O_TRACESECCOMP | PTRACE_O_EXITKILL) == 0 ? 0 : errno;
        ptrace(PTRACE_CONT, pid, 0, 0);
        for (;;) {
            if (waitpid(pid, &status, 0) < 0 || WIFEXITED(status) || WIFSIGNALED(status)) break;
            if (status >> 8 != (SIGTRAP | (PTRACE_EVENT_SECCOMP << 8))) {
                ptrace(PTRACE_CONT, pid, 0, WIFSTOPPED(status) && WSTOPSIG(status) != SIGTRAP ? WSTOPSIG(status) : 0);
                continue;
            }
            stops++;
            struct user_regs_struct regs;
            ptrace(PTRACE_GETREGS, pid, 0, &regs);
            long nr = (long)regs.orig_rax;
            uint64_t addr = nr == SYS_chmod ? regs.rdi : regs.rsi;
            uint64_t mode = nr == SYS_chmod ? regs.rsi : regs.rdx;
            char path[4096] = "", mem[64];
            snprintf(mem, sizeof mem, "/proc/%d/mem", pid);
            int mfd = open(mem, O_RDONLY | O_CLOEXEC);
            if (mfd >= 0) { (void)!pread(mfd, path, sizeof path - 1, (off_t)addr); close(mfd); }
            if (!path_inside(path, in_dir)) {
                regs.orig_rax = (uint64_t)-1;  // skip the call
                regs.rax = (uint64_t)-EPERM;
                refused++;
            } else if (nr == SYS_utimensat) {
                passed++;  // let the kernel run it unchanged
            } else {
                int d = open(in_dir, O_PATH | O_DIRECTORY | O_CLOEXEC);
                int rc = fchmodat(d, path + strlen(in_dir) + 1, (mode_t)(mode & 0777), 0);
                regs.orig_rax = (uint64_t)-1;
                regs.rax = rc == 0 ? 0 : (uint64_t)-errno;
                close(d);
                performed++;
            }
            ptrace(PTRACE_SETREGS, pid, 0, &regs);
            ptrace(PTRACE_CONT, pid, 0, 0);
        }
    }
    int r[4] = { -1, -1, -1, -1 };
    ssize_t got = read(results[0], r, sizeof r);
    close(results[0]);
    struct stat in_st, out_st;
    stat(in_file, &in_st);
    stat(out_file, &out_st);
    printf("\"seccompTrace\":{");
    json_str("setOptions", err_name(setopt < 0 ? 0 : setopt), 1);
    printf("\"traceStops\":%d,\"performedBySupervisor\":%d,\"refused\":%d,\"passedThrough\":%d,\"childExit\":%d,",
        stops, performed, refused, passed, WIFEXITED(status) ? WEXITSTATUS(status) : -1);
    json_str("chmodInside", got == sizeof r ? err_name(r[0]) : "no result", 1);
    json_str("chmodOutside", got == sizeof r ? err_name(r[1]) : "no result", 1);
    json_str("utimensatInside", got == sizeof r ? err_name(r[2]) : "no result", 1);
    json_str("chmodSetuidInside", got == sizeof r ? err_name(r[3]) : "no result", 1);
    printf("\"insideModeAfter\":\"%o\",\"insideMtimeAfter\":%lld,\"outsideModeAfter\":\"%o\"},",
        in_st.st_mode & 07777, (long long)in_st.st_mtime, out_st.st_mode & 07777);
}
#else
static void probe_seccomp_trace(void) { printf("\"seccompTrace\":{\"skipped\":\"x86_64 only\"},"); }
#endif

// ---- P2: child subreaper -------------------------------------------------------------

static void probe_subreaper(void) {
    int set = prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0 ? 0 : errno;
    int is = 0;
    prctl(PR_GET_CHILD_SUBREAPER, &is, 0, 0, 0);
    int fds[2];
    if (pipe(fds) < 0) return;
    pid_t self = getpid();
    pid_t middle = fork();
    if (middle == 0) {
        pid_t grand = fork();
        if (grand == 0) {
            // Detach like a daemon: new session, so the old process group no longer contains it.
            int sid = setsid();
            (void)sid;
            sleep(30);
            _exit(0);
        }
        (void)!write(fds[1], &grand, sizeof grand);
        _exit(0);
    }
    close(fds[1]);
    pid_t grand = -1;
    (void)!read(fds[0], &grand, sizeof grand);
    close(fds[0]);
    waitpid(middle, NULL, 0);
    usleep(100000);
    char path[64], stat[512] = "";
    snprintf(path, sizeof path, "/proc/%d/stat", grand);
    read_first_line(path, stat, sizeof stat);
    // Fields after the command name: state ppid pgrp session.
    char *close_paren = strrchr(stat, ')');
    int ppid = -1, pgrp = -1, session = -1;
    char state = '?';
    if (close_paren) sscanf(close_paren + 2, "%c %d %d %d", &state, &ppid, &pgrp, &session);
    // A process-group kill of the original group no longer reaches it.
    int group_kill = kill(-middle, SIGKILL) == 0 ? 0 : errno;
    int alive_after_group_kill = kill(grand, 0) == 0;
    // proc children list (CONFIG_PROC_CHILDREN) lets a supervisor find adopted processes.
    char children_path[80], children[256] = "";
    snprintf(children_path, sizeof children_path, "/proc/%d/task/%d/children", self, self);
    read_first_line(children_path, children, sizeof children);
    int kill_rc = kill(grand, SIGKILL) == 0 ? 0 : errno;
    int status = 0;
    pid_t reaped = waitpid(grand, &status, 0);
    printf("\"subreaper\":{");
    json_str("set", err_name(set), 1);
    printf("\"enabled\":%s,\"grandchildPpid\":%d,\"supervisorPid\":%d,\"adopted\":%s,\"grandchildSession\":%d,",
        is ? "true" : "false", ppid, self, ppid == self ? "true" : "false", session);
    json_str("groupKillOfOldGroup", err_name(group_kill), 1);
    printf("\"aliveAfterGroupKill\":%s,", alive_after_group_kill ? "true" : "false");
    json_str("procChildrenList", children, 1);
    json_str("killAdopted", err_name(kill_rc), 1);
    printf("\"reapedByWaitpid\":%s},", reaped == grand ? "true" : "false");
    prctl(PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0);
}

// ---- P3: Landlock TCP rules ----------------------------------------------------------

static int listen_any(uint16_t *port) {
    int s = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    if (s < 0 || bind(s, (struct sockaddr *)&a, sizeof a) < 0 || listen(s, 8) < 0) return -1;
    socklen_t len = sizeof a;
    getsockname(s, (struct sockaddr *)&a, &len);
    *port = ntohs(a.sin_port);
    return s;
}

static int try_connect(uint16_t port) {
    int s = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (s < 0) return errno;
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    int rc = connect(s, (struct sockaddr *)&a, sizeof a) == 0 ? 0 : errno;
    close(s);
    return rc;
}

static void probe_landlock_net(int abi) {
    uint16_t allowed = 0, other = 0;
    int a = listen_any(&allowed), b = listen_any(&other);
    int pipefd[2];
    if (a < 0 || b < 0 || pipe(pipefd) < 0) { printf("\"landlockNet\":{\"error\":\"setup\"},"); return; }
    pid_t pid = fork();
    if (pid == 0) {
        int r[5] = { -1, -1, -1, -1, -1 };
        struct ll_ruleset_attr attr = { .net = LL_NET_CONNECT_TCP | LL_NET_BIND_TCP };
        int rules = (int)syscall(SYS_landlock_create_ruleset, &attr, offsetof(struct ll_ruleset_attr, scoped), 0);
        r[0] = rules < 0 ? errno : 0;
        if (rules >= 0) {
            struct ll_net_port rule = { .allowed_access = LL_NET_CONNECT_TCP, .port = allowed };
            r[1] = syscall(SYS_landlock_add_rule, rules, LL_RULE_NET_PORT, &rule, 0) == 0 ? 0 : errno;
            prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
            r[2] = syscall(SYS_landlock_restrict_self, rules, 0) == 0 ? 0 : errno;
            r[3] = try_connect(allowed);
            r[4] = try_connect(other);
        }
        (void)!write(pipefd[1], r, sizeof r);
        _exit(0);
    }
    close(pipefd[1]);
    int r[5] = { -1, -1, -1, -1, -1 };
    (void)!read(pipefd[0], r, sizeof r);
    waitpid(pid, NULL, 0);
    // UDP is not covered by Landlock: a confined process could still send datagrams (DNS, QUIC).
    printf("\"landlockNet\":{\"abiHasNet\":%s,", abi >= 4 ? "true" : "false");
    json_str("createRuleset", err_name(r[0] < 0 ? 0 : r[0]), 1);
    json_str("addPortRule", err_name(r[1] < 0 ? 0 : r[1]), 1);
    json_str("restrict", err_name(r[2] < 0 ? 0 : r[2]), 1);
    json_str("connectAllowedPort", err_name(r[3] < 0 ? 0 : r[3]), 1);
    json_str("connectOtherPort", err_name(r[4] < 0 ? 0 : r[4]), 0);
    printf("},");
    close(a);
    close(b);
}

// ---- P4: rlimits and priority --------------------------------------------------------

static int count_uid_tasks(uid_t uid, int *processes) {
    DIR *d = opendir("/proc");
    int threads = 0;
    *processes = 0;
    if (!d) return -1;
    for (struct dirent *e; (e = readdir(d));) {
        if (e->d_name[0] < '0' || e->d_name[0] > '9') continue;
        pid_t pid = atoi(e->d_name);
        if (status_field(pid, "Uid") != (long)uid) continue;
        (*processes)++;
        long t = status_field(pid, "Threads");
        threads += t > 0 ? (int)t : 1;
    }
    closedir(d);
    return threads;
}

static void probe_limits(void) {
    int processes = 0;
    int threads = count_uid_tasks(getuid(), &processes);
    long pid1_threads = status_field(1, "Threads");
    long pid1_rss = status_field(1, "VmRSS");
    long pid1_vsz = status_field(1, "VmSize");
    // RLIMIT_NPROC counts every task of the real user id (per user namespace), not the command's own.
    int pipefd[2];
    if (pipe(pipefd) < 0) return;
    pid_t pid = fork();
    if (pid == 0) {
        setpgid(0, 0);  // the cleanup below signals this group only
        struct rlimit l = { .rlim_cur = (rlim_t)threads + 8, .rlim_max = (rlim_t)threads + 8 };
        int r[4] = { setrlimit(RLIMIT_NPROC, &l) == 0 ? 0 : errno, 0, 0, 0 };
        for (int i = 0; i < 32; i++) {
            pid_t c = fork();
            if (c == 0) { pause(); _exit(0); }
            if (c < 0) { r[2] = errno; break; }
            r[1]++;
        }
        signal(SIGTERM, SIG_IGN);
        kill(0, SIGTERM);
        // Niceness: raising it needs no capability; lowering it again does.
        r[3] = setpriority(PRIO_PROCESS, 0, 10) == 0 ? 0 : errno;
        int back = setpriority(PRIO_PROCESS, 0, 0) == 0 ? 0 : errno;
        int out[6] = { r[0], r[1], r[2], r[3], back, getpriority(PRIO_PROCESS, 0) };
        (void)!write(pipefd[1], out, sizeof out);
        _exit(0);
    }
    close(pipefd[1]);
    int out[6] = { 0 };
    (void)!read(pipefd[0], out, sizeof out);
    close(pipefd[0]);
    while (waitpid(-1, NULL, WNOHANG) > 0) {}
    waitpid(pid, NULL, 0);

    // RLIMIT_CPU: a busy loop is ended by SIGXCPU after the soft limit.
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    pid_t burner = fork();
    if (burner == 0) {
        struct rlimit l = { .rlim_cur = 1, .rlim_max = 2 };
        setrlimit(RLIMIT_CPU, &l);
        for (volatile unsigned long i = 0;; i++) {}
    }
    int status = 0;
    waitpid(burner, &status, 0);
    clock_gettime(CLOCK_MONOTONIC, &t1);
    long ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;

    printf("\"limits\":{\"uidProcesses\":%d,\"uidTasks\":%d,\"servicePid1Threads\":%ld,\"servicePid1RssKiB\":%ld,"
        "\"servicePid1VmSizeKiB\":%ld,", processes, threads, pid1_threads, pid1_rss, pid1_vsz);
    json_str("nprocSet", err_name(out[0]), 1);
    printf("\"nprocLimit\":%d,\"forksBeforeLimit\":%d,", threads + 8, out[1]);
    json_str("forkErrorAtLimit", err_name(out[2]), 1);
    json_str("raiseNiceTo10", err_name(out[3]), 1);
    json_str("lowerNiceBackTo0", err_name(out[4]), 1);
    printf("\"niceAfter\":%d,", out[5]);
    printf("\"cpuLimitSignal\":%d,\"cpuLimitSignalName\":\"%s\",\"cpuLimitWallMs\":%ld},",
        WIFSIGNALED(status) ? WTERMSIG(status) : 0, WIFSIGNALED(status) ? sigabbrev_np(WTERMSIG(status)) : "none", ms);
}

static void probe_cgroup(void) {
    char memory_max[64], memory_current[64], pids_max[64], cpu_max[64];
    read_first_line("/sys/fs/cgroup/memory.max", memory_max, sizeof memory_max);
    read_first_line("/sys/fs/cgroup/memory.current", memory_current, sizeof memory_current);
    read_first_line("/sys/fs/cgroup/pids.max", pids_max, sizeof pids_max);
    read_first_line("/sys/fs/cgroup/cpu.max", cpu_max, sizeof cpu_max);
    int mk = mkdir("/sys/fs/cgroup/sb0-probe", 0755) == 0 ? 0 : errno;
    if (mk == 0) rmdir("/sys/fs/cgroup/sb0-probe");
    printf("\"cgroup\":{");
    json_str("memoryMax", memory_max, 1);
    json_str("memoryCurrent", memory_current, 1);
    json_str("pidsMax", pids_max, 1);
    json_str("cpuMax", cpu_max, 1);
    json_str("createChildGroup", err_name(mk), 0);
    printf("},");
}

int main(void) {
    struct utsname u;
    uname(&u);
    int abi = landlock_abi();
    char seccomp[256], nnp[256], cap[256], yama[32];
    FILE *f = fopen("/proc/self/status", "r");
    char line[256];
    seccomp[0] = nnp[0] = cap[0] = '\0';
    while (f && fgets(line, sizeof line, f)) {
        line[strcspn(line, "\n")] = '\0';
        if (!strncmp(line, "Seccomp:", 8)) snprintf(seccomp, sizeof seccomp, "%s", line + 9);
        if (!strncmp(line, "NoNewPrivs:", 11)) snprintf(nnp, sizeof nnp, "%s", line + 12);
        if (!strncmp(line, "CapEff:", 7)) snprintf(cap, sizeof cap, "%s", line + 8);
    }
    if (f) fclose(f);
    read_first_line("/proc/sys/kernel/yama/ptrace_scope", yama, sizeof yama);
    printf("{");
    json_str("kernel", u.release, 1);
    json_str("machine", u.machine, 1);
    printf("\"uid\":%d,\"landlockAbi\":%d,", getuid(), abi);
    json_str("landlockAbiError", abi < 0 ? err_name(errno) : "ok", 1);
    json_str("seccompMode", seccomp, 1);
    json_str("noNewPrivs", nnp, 1);
    json_str("capEff", cap, 1);
    json_str("yamaPtraceScope", yama, 1);
    printf("\"cpus\":%ld,", sysconf(_SC_NPROCESSORS_ONLN));
    fflush(stdout);
    probe_unotify();
    fflush(stdout);
    probe_seccomp_trace();
    fflush(stdout);
    probe_subreaper();
    fflush(stdout);
    if (abi >= 4) probe_landlock_net(abi);
    else printf("\"landlockNet\":{\"abiHasNet\":false},");
    fflush(stdout);
    probe_limits();
    probe_cgroup();
    printf("\"done\":true}\n");
    return 0;
}
