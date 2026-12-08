#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <seccomp.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#define READ (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define WRITE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR | \
  LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR | \
  LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO | \
  LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER | \
  LANDLOCK_ACCESS_FS_TRUNCATE)
#define EXEC LANDLOCK_ACCESS_FS_EXECUTE

static int allow_path(int policy, const char *path, __u64 access) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) return errno == ENOENT ? 0 : -1;
  struct stat statbuf;
  if (fstat(fd, &statbuf) < 0) {
    close(fd);
    return -1;
  }
  if (!S_ISDIR(statbuf.st_mode)) access &= ~LANDLOCK_ACCESS_FS_READ_DIR;
  struct landlock_path_beneath_attr rule = { .allowed_access = access, .parent_fd = fd };
  int result = syscall(SYS_landlock_add_rule, policy, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
  close(fd);
  return result;
}

static int restrict_files(const char *workdir, const char *program, bool python) {
  if (syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) < 3) return -1;
  struct landlock_ruleset_attr rules = { .handled_access_fs = READ | WRITE | EXEC };
  int policy = syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0);
  if (policy < 0) return -1;
  __u64 system_access = READ | (python ? 0 : EXEC);
  int result =
    allow_path(policy, "/usr", system_access) ||
    allow_path(policy, "/lib", system_access) ||
    allow_path(policy, "/lib64", system_access) ||
    allow_path(policy, "/bin", system_access) ||
    allow_path(policy, "/etc/ld.so.cache", LANDLOCK_ACCESS_FS_READ_FILE) ||
    allow_path(policy, "/lib64/ld-linux-x86-64.so.2", LANDLOCK_ACCESS_FS_READ_FILE | EXEC) ||
    allow_path(policy, "/lib/ld-linux-aarch64.so.1", LANDLOCK_ACCESS_FS_READ_FILE | EXEC) ||
    allow_path(policy, program, LANDLOCK_ACCESS_FS_READ_FILE | EXEC) ||
    allow_path(policy, workdir, READ | WRITE) ||
    syscall(SYS_landlock_restrict_self, policy, 0);
  close(policy);
  return result;
}

static int restrict_syscalls(bool python) {
  const char *blocked[] = {
    "socket", "socketpair", "socketcall", "io_uring_setup", "io_uring_enter", "io_uring_register",
    "setpgid", "setsid", "kill", "tkill", "tgkill", "pidfd_open", "pidfd_send_signal",
    "ptrace", "process_vm_readv", "process_vm_writev", "mount", "umount2", "pivot_root",
    "unshare", "setns", "bpf", "perf_event_open", "rt_sigqueueinfo", "rt_tgsigqueueinfo",
  };
  scmp_filter_ctx filter = seccomp_init(SCMP_ACT_ALLOW);
  if (!filter) return -1;
  for (size_t i = 0; i < sizeof(blocked) / sizeof(blocked[0]); i++) {
    int syscall = seccomp_syscall_resolve_name(blocked[i]);
    if (syscall != __NR_SCMP_ERROR && seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), syscall, 0) < 0) goto fail;
  }
  if (python &&
      (seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), SCMP_SYS(fork), 0) < 0 ||
       seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), SCMP_SYS(vfork), 0) < 0 ||
       seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), SCMP_SYS(clone), 0) < 0 ||
       seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), SCMP_SYS(clone3), 0) < 0)) goto fail;
  int result = seccomp_load(filter);
  seccomp_release(filter);
  return result;
fail:
  seccomp_release(filter);
  return -1;
}

int main(int argc, char **argv) {
  if (argc < 5) return 126;
  bool python = strcmp(argv[1], "python") == 0;
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 ||
      restrict_files(argv[2], argv[3], python) != 0 || restrict_syscalls(python) != 0) {
    fputs("Sandbox isolation could not be enabled.\n", stderr);
    return 126;
  }
  execv(argv[3], &argv[3]);
  perror("Sandbox exec");
  return 126;
}
