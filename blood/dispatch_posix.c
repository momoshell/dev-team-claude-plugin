/* Runs `node` in the foreground for the verbs Blood has not ported (crew.main).
 *
 * The child gets its own process group, so a signal sent to this process's PID
 * reaches every foreground Node process, and the jobs Node detaches are left
 * alone. cwd, environment and fds 0/1/2 are inherited untouched.
 */
#define _DEFAULT_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static const int RELAYED[] = {SIGINT, SIGTERM, SIGHUP, SIGQUIT, SIGTSTP};
#define RELAYED_COUNT (sizeof RELAYED / sizeof RELAYED[0])

static volatile sig_atomic_t pending[RELAYED_COUNT];

static void note(int sig) {
    for (size_t i = 0; i < RELAYED_COUNT; i++)
        if (RELAYED[i] == sig) pending[i] = 1;
}

static uint64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000 + (uint64_t)t.tv_nsec / 1000000;
}

static void nap(void) {
    struct timespec t = {0, 10 * 1000000};
    nanosleep(&t, NULL);
}

/* tcsetpgrp from a background group raises SIGTTOU unless it is blocked. */
static void give_tty(int tty, pid_t group) {
    sigset_t ttou, old;
    sigemptyset(&ttou);
    sigaddset(&ttou, SIGTTOU);
    sigprocmask(SIG_BLOCK, &ttou, &old);
    tcsetpgrp(tty, group);
    sigprocmask(SIG_SETMASK, &old, NULL);
}

/* `args` is the script and its arguments, each ended by a NUL byte.
 * Returns the exit code, or -errno when node could not be started. A child
 * ended by a signal ends this process with the same signal. */
int32_t crew_run_node(const uint8_t *args, size_t len, uint64_t stop_grace_ms) {
    size_t count = 0;
    for (size_t i = 0; i < len; i++) count += args[i] == 0;
    char **argv = calloc(count + 2, sizeof *argv);
    if (!argv) return -ENOMEM;
    argv[0] = "node";
    for (size_t i = 0, at = 0; i < count; i++) {
        argv[i + 1] = (char *)args + at;
        at += strlen(argv[i + 1]) + 1;
    }

    int report[2];
    if (pipe(report) != 0) {
        int err = errno;
        free(argv);
        return -err;
    }
    fcntl(report[0], F_SETFD, FD_CLOEXEC);
    fcntl(report[1], F_SETFD, FD_CLOEXEC);

    /* Blocked until the child's group exists, so no signal is lost in between. */
    sigset_t block, mask;
    sigemptyset(&block);
    for (size_t i = 0; i < RELAYED_COUNT; i++) sigaddset(&block, RELAYED[i]);
    sigprocmask(SIG_BLOCK, &block, &mask);

    struct sigaction before[RELAYED_COUNT], before_pipe, before_chld, act;
    memset(&act, 0, sizeof act);
    sigemptyset(&act.sa_mask);
    act.sa_handler = note;
    for (size_t i = 0; i < RELAYED_COUNT; i++) {
        pending[i] = 0;
        sigaction(RELAYED[i], NULL, &before[i]);
        /* A signal the caller ignores stays ignored, here and in Node. */
        if (before[i].sa_handler != SIG_IGN) sigaction(RELAYED[i], &act, NULL);
    }
    act.sa_handler = SIG_DFL;
    sigaction(SIGPIPE, NULL, &before_pipe);
    sigaction(SIGCHLD, &act, &before_chld);

    pid_t pid = fork();
    if (pid == 0) {
        setpgid(0, 0);
        for (size_t i = 0; i < RELAYED_COUNT; i++) sigaction(RELAYED[i], &before[i], NULL);
        sigaction(SIGPIPE, &act, NULL);
        sigaction(SIGCHLD, &before_chld, NULL);
        sigprocmask(SIG_SETMASK, &mask, NULL);
        execvp("node", argv);
        int err = errno;
        ssize_t sent = write(report[1], &err, sizeof err);
        (void)sent;
        _exit(127);
    }
    int failed = pid < 0 ? errno : 0;
    if (pid > 0) setpgid(pid, pid);
    sigprocmask(SIG_SETMASK, &mask, NULL);
    close(report[1]);
    if (pid > 0) {
        int err = 0;
        ssize_t got;
        do got = read(report[0], &err, sizeof err);
        while (got < 0 && errno == EINTR);
        if (got == (ssize_t)sizeof err) {
            failed = err;
            while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
        }
    }
    close(report[0]);
    free(argv);

    int tty = -1;
    for (int fd = 0; fd <= 2 && tty < 0; fd++)
        if (isatty(fd) && tcgetpgrp(fd) >= 0) tty = fd;
    /* With all three redirected, Node can still open the controlling terminal. */
    int opened = -1;
    if (tty < 0) tty = opened = open("/dev/tty", O_RDWR | O_CLOEXEC);
    int handed = 0;
    int interrupted = 0;
    uint64_t deadline = 0;
    int status = 0;

    while (!failed) {
        for (size_t i = 0; i < RELAYED_COUNT; i++) {
            if (!pending[i]) continue;
            pending[i] = 0;
            kill(-pid, RELAYED[i]);
            if (RELAYED[i] == SIGTSTP) continue;
            kill(-pid, SIGCONT); /* a stopped group must run to handle it */
            if (!interrupted) deadline = now_ms() + stop_grace_ms;
            interrupted = 1;
        }
        pid_t done = waitpid(pid, &status, WNOHANG | WUNTRACED);
        if (done < 0 && errno != EINTR) {
            failed = errno;
        } else if (done == pid && WIFSTOPPED(status)) {
            int sig = WSTOPSIG(status);
            int wants_tty = sig == SIGTTIN || sig == SIGTTOU;
            /* The terminal is handed over only when Node asks for it, so that a
             * pager in this process's pipeline keeps it until then. */
            if (wants_tty && tty >= 0 && tcgetpgrp(tty) == getpgrp()) {
                give_tty(tty, pid);
                handed = 1;
            } else {
                /* Stop the whole job as the shell expects, then carry on. */
                if (handed && tcgetpgrp(tty) == pid) give_tty(tty, getpgrp());
                kill(0, wants_tty ? sig : SIGSTOP);
                if (handed && tcgetpgrp(tty) == getpgrp()) give_tty(tty, pid);
            }
            kill(-pid, SIGCONT);
        } else if (done == pid) {
            break;
        }
        if (interrupted && now_ms() >= deadline) kill(-pid, SIGKILL);
        nap();
    }

    if (!failed && WIFSIGNALED(status) && !interrupted &&
        (WTERMSIG(status) == SIGINT || WTERMSIG(status) == SIGTERM)) {
        deadline = now_ms() + stop_grace_ms;
        interrupted = 1;
    }
    /* Only an interrupted run is swept: the launcher may die before its worker.
     * A group id is not reused while the group has a member. */
    while (!failed && interrupted && kill(-pid, 0) == 0) {
        if (now_ms() >= deadline) {
            kill(-pid, SIGKILL);
            break;
        }
        nap();
    }

    if (handed) give_tty(tty, getpgrp());
    if (opened >= 0) close(opened);
    for (size_t i = 0; i < RELAYED_COUNT; i++) sigaction(RELAYED[i], &before[i], NULL);
    sigaction(SIGPIPE, &before_pipe, NULL);
    sigaction(SIGCHLD, &before_chld, NULL);

    if (failed) return -failed;
    if (WIFSIGNALED(status)) {
        int sig = WTERMSIG(status);
        sigset_t one;
        sigemptyset(&one);
        sigaddset(&one, sig);
        signal(sig, SIG_DFL);
        sigprocmask(SIG_UNBLOCK, &one, NULL);
        raise(sig);
        return 128 + sig;
    }
    return WEXITSTATUS(status);
}
