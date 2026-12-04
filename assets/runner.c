// SPDX-License-Identifier: Apache-2.0
// /prog for interpreted runtimes (Python, Node.js): the program to run is described by files in the image, so
// arguments may contain spaces and the environment is exact.
//   /etc/exhumo-argv  NUL-separated argv (argv[0] = absolute path of the interpreter)
//   /etc/exhumo-env   NUL-separated KEY=VALUE (the whole environment; nothing is inherited)
//   /etc/exhumo-cwd   working directory (optional)
// Arguments given on the kernel command line after /prog are appended to argv.
// Built freestanding against nolibc like assets/init.c (assets/build-init.sh).
#include "nolibc.h"

static char abuf[65536], ebuf[65536];
static char *av[1024], *ev[512];

static long slurp(const char *path, char *buf, long cap) {
  long fd = open(path, O_RDONLY, 0); if (fd < 0) return -1;
  long n = 0, r;
  while (n < cap - 1 && (r = read(fd, buf + n, cap - 1 - n)) > 0) n += r;
  close(fd); buf[n] = 0; return n;
}
static int split(char *buf, long n, char **out, int max) {
  int k = 0; long i = 0;
  while (i < n && k < max - 1) { out[k++] = buf + i; while (i < n && buf[i]) i++; i++; }
  out[k] = 0; return k;
}

int main(int argc, char **argv) {
  long na = slurp("/etc/exhumo-argv", abuf, sizeof abuf);
  if (na <= 0) { fprintf(stderr, "exhumo runner: /etc/exhumo-argv missing\n"); return 127; }
  int k = split(abuf, na, av, 1000);
  for (int i = 1; i < argc && k < 1022; i++) av[k++] = argv[i];
  av[k] = 0;
  long ne = slurp("/etc/exhumo-env", ebuf, sizeof ebuf);
  if (ne > 0) split(ebuf, ne, ev, 512); else ev[0] = 0;
  char cwd[1024]; long nc = slurp("/etc/exhumo-cwd", cwd, sizeof cwd);
  while (nc > 0 && (cwd[nc - 1] == '\n' || cwd[nc - 1] == '\r')) cwd[--nc] = 0;
  if (nc > 0 && chdir(cwd) != 0) fprintf(stderr, "exhumo runner: chdir %s failed\n", cwd);
  execve(av[0], av, ev);
  fprintf(stderr, "exhumo runner: execve %s failed (errno %d)\n", av[0], errno);
  return 127;
}
