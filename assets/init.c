// SPDX-License-Identifier: Apache-2.0
// PID 1 for exhumo guests: mounts /dev /proc /tmp, brings loopback up, runs /prog with the kernel cmdline args,
// prints "KA_DONE status=<wait status>" and powers off.
// Built with -DEXHUMO_CWD (assets/init-cwd-aarch64, used only for images that carry a package's fixture files): the
// program starts in the directory named by /etc/exhumo-cwd, as `go test` runs a test binary in its package directory.
// The plain build (assets/init-aarch64) is unchanged, so images without fixtures keep their bytes and their seeds.
//
// Built freestanding against the Linux kernel's nolibc (tools/include/nolibc, LGPL-2.1 OR MIT): no glibc, no musl.
// See assets/build-init.sh (pinned nolibc version, reproducible flags) and THIRD-PARTY.md.
#include "nolibc.h"

#define SIOCGIFFLAGS 0x8913
#define SIOCSIFFLAGS 0x8914
#define IFF_UP 0x1
#define IFF_RUNNING 0x40
#define AF_INET 2
#define SOCK_DGRAM 2

struct ifreq_min { char name[16]; short flags; char pad[22]; }; // sizeof(struct ifreq) == 40 on LP64

static long xsocket(int d, int t, int p) { return my_syscall3(__NR_socket, d, t, p); }
static void xsync(void) { my_syscall0(__NR_sync); }

static void loopback_up(void) {
  long fd = xsocket(AF_INET, SOCK_DGRAM, 0);
  if (fd < 0) { fprintf(stderr, "init: socket: error %ld\n", -fd); return; }
  struct ifreq_min r; memset(&r, 0, sizeof r); strcpy(r.name, "lo");
  if (ioctl(fd, SIOCGIFFLAGS, &r) != 0) perror("init: lo get");
  else { r.flags |= IFF_UP | IFF_RUNNING; if (ioctl(fd, SIOCSIFFLAGS, &r) != 0) perror("init: lo up"); else fprintf(stderr, "init: lo up\n"); }
  close(fd);
}

int main(int argc, char **argv) {
  mkdir("/dev", 0755); mkdir("/proc", 0755); mkdir("/tmp", 01777);
  mount("devtmpfs", "/dev", "devtmpfs", 0, 0);
  mount("proc", "/proc", "proc", 0, 0);
  mount("tmpfs", "/tmp", "tmpfs", 0, 0);
  loopback_up();
  if (argc < 2) { fprintf(stderr, "init: no program\n"); return 1; }
#ifdef EXHUMO_CWD
  char cwd[1024]; long cfd = open("/etc/exhumo-cwd", O_RDONLY, 0);
  if (cfd >= 0) {
    long n = read(cfd, cwd, sizeof cwd - 1); close(cfd);
    while (n > 0 && (cwd[n - 1] == '\n' || cwd[n - 1] == '\r')) n--;
    cwd[n > 0 ? n : 0] = 0;
  } else cwd[0] = 0;
#endif
  pid_t p = fork();
#ifdef EXHUMO_CWD
  if (p == 0 && cwd[0] && chdir(cwd) != 0) fprintf(stderr, "init: chdir %s failed\n", cwd);
#endif
  if (p == 0) { execve(argv[1], argv + 1, environ); perror("execve"); exit(127); }
  int st = 0;
  for (;;) { int s = 0; pid_t q = waitpid(-1, &s, 0); if (q == p) { st = s; break; } if (q < 0 && errno != EINTR) break; }
  printf("\nKA_DONE status=%d\n", st); fflush(stdout);
  xsync(); reboot(LINUX_REBOOT_CMD_POWER_OFF);
  for (;;) sleep(3600);
}
