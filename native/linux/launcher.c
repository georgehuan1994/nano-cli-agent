#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/openat2.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

enum { startup_fd = 3, control_fd = 4, root_fd = 5, filter_fd = 6 };

/** 报告可信启动器的系统错误 */
static void fail(const char *operation) {
    perror(operation);
    _exit(125);
}

/** 在创建进程的父进程失联时结束，复验安装通知之前可能发生的退出 */
static void bind_lifetime(pid_t parent) {
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) < 0)
        fail("PR_SET_PDEATHSIG");
    if (getppid() != parent)
        _exit(125);
}

/** 打开不经过符号链接的实际目录 */
static int open_directory(const char *path) {
    struct open_how how = {
        .flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
        .resolve = RESOLVE_NO_SYMLINKS,
    };
    int fd = (int)syscall(SYS_openat2, AT_FDCWD, path, &how, sizeof how);
    if (fd < 0)
        fail("openat2");
    return fd;
}

/** 还原 mountinfo 的路径内转义 */
static void decode_mountpoint(char *path) {
    char *out = path;
    for (char *in = path; *in != '\0'; ++in) {
        if (*in == '\\' && strspn(in + 1, "01234567") >= 3) {
            *out++ = (char)((in[1] - '0') * 64 + (in[2] - '0') * 8 + in[3] - '0');
            in += 3;
        } else {
            *out++ = *in;
        }
    }
    *out = '\0';
}

/** 工作区的递归 bind 不能包含其他宿主挂载 */
static void reject_submounts(const char *root) {
    FILE *mounts = fopen("/proc/self/mountinfo", "re");
    if (!mounts)
        fail("mountinfo");
    char *line = NULL;
    size_t capacity = 0;
    size_t length = strlen(root);
    while (getline(&line, &capacity, mounts) >= 0) {
        char *save = NULL;
        char *field = strtok_r(line, " ", &save);
        for (int i = 0; i < 4 && field; ++i)
            field = strtok_r(NULL, " ", &save);
        if (!field) {
            errno = EINVAL;
            fail("mountinfo");
        }
        decode_mountpoint(field);
        if (!strncmp(field, root, length) && field[length] == '/') {
            fprintf(stderr, "Nano workspace contains a nested mount: %s\n", field);
            _exit(125);
        }
    }
    if (ferror(mounts))
        fail("mountinfo");
    free(line);
    fclose(mounts);
}

/** 固定系统调用架构并限制能够连接宿主的套接字与异步系统调用入口 */
static void stage_filter(void) {
    struct sock_filter code[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_io_uring_setup, 5, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 0, 5),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 2, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET, 2, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_INET6, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    int fd = (int)syscall(SYS_memfd_create, "nano-seccomp", 0);
    if (fd < 0 || write(fd, code, sizeof code) != sizeof code || lseek(fd, 0, SEEK_SET) != 0)
        fail("seccomp filter");
    if (fd != filter_fd) {
        if (dup2(fd, filter_fd) < 0)
            fail("seccomp fd");
        close(fd);
    }
}

/** 在新挂载中验证 cwd 并通过专用 fd 确认 exec 成功 */
static void launch_payload(char **args) {
    if (strcmp(args[0], "-"))
        reject_submounts(args[0]);

    struct stat checked;
    int cwd = open_directory(args[1]);
    if (fstat(cwd, &checked) < 0)
        fail("fstat cwd");
    if ((uintmax_t)checked.st_dev != strtoumax(args[2], NULL, 10) ||
        (uintmax_t)checked.st_ino != strtoumax(args[3], NULL, 10)) {
        errno = ESTALE;
        fail("working directory changed");
    }
    if (fchdir(cwd) < 0 || fcntl(startup_fd, F_SETFD, FD_CLOEXEC) < 0)
        fail("prepare exec");
    close(cwd);
    if (write(startup_fd, "S", 1) != 1)
        fail("startup acknowledgement");
    execv(args[4], &args[4]);
    int error = errno;
    if (write(startup_fd, "E", 1) != 1)
        fail("exec acknowledgement");
    errno = error;
    fail("exec target");
}

/** 配置隔离并启动 Bubblewrap，其父进程与 namespace init 共同管理作业树 */
static void start_bwrap(char **args, bool workspace, bool terminal, pid_t parent) {
    bind_lifetime(parent);
    close(control_fd);
    int cwd = open_directory(args[1]);
    struct stat checked;
    if (fstat(cwd, &checked) < 0)
        fail("fstat cwd");
    close(cwd);
    char device[32], inode[32];
    snprintf(device, sizeof device, "%ju", (uintmax_t)checked.st_dev);
    snprintf(inode, sizeof inode, "%ju", (uintmax_t)checked.st_ino);

    const char *root = args[0];
    if (workspace) {
        reject_submounts(root);
        int fd = open_directory(root);
        if (fd == root_fd) {
            if (fcntl(root_fd, F_SETFD, 0) < 0)
                fail("workspace fd");
        } else {
            if (dup2(fd, root_fd) < 0)
                fail("workspace fd");
            close(fd);
        }
        stage_filter();
    }

    const char *options[56] = {
        "/usr/bin/bwrap", "--unshare-user", "--unshare-pid", "--die-with-parent", "--disable-userns",
        "--cap-drop", "ALL",
    };
    size_t length = 7;
    if (workspace) {
        const char *restricted[] = {
            "--unshare-ipc", "--unshare-net", "--ro-bind", "/", "/", "--dev", "/dev",
            "--proc", "/proc", "--tmpfs", "/run", "--dir", "/run/nano-tmp",
            "--setenv", "TMPDIR", "/run/nano-tmp", "--bind-fd", "5", root, "--seccomp", "6",
        };
        memcpy(options + length, restricted, sizeof restricted);
        length += sizeof restricted / sizeof *restricted;
    } else {
        const char *host[] = { "--bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc" };
        memcpy(options + length, host, sizeof host);
        length += sizeof host / sizeof *host;
    }
    if (!terminal)
        options[length++] = "--new-session";
    options[length++] = "--";
    options[length++] = args[2];
    options[length++] = "exec";
    options[length++] = workspace ? root : "-";
    options[length++] = args[1];
    options[length++] = device;
    options[length++] = inode;
    size_t count = 0;
    while (args[3 + count])
        ++count;
    char **argv = calloc(length + count + 1, sizeof *argv);
    if (!argv)
        fail("bwrap arguments");
    for (size_t i = 0; i < length; ++i)
        argv[i] = (char *)options[i];
    memcpy(argv + length, args + 3, count * sizeof *argv);
    execv(argv[0], argv);
    fail("exec bubblewrap");
}

struct relay {
    uint8_t bytes[65536];
    size_t start;
    size_t end;
};

/** 管道和 PTY master 都以非阻塞方式传输，避免互相等待 */
static void nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0)
        fail("nonblocking IO");
}

/** 将一段可用输入放入当前为空的缓冲区 */
static bool fill(int fd, struct relay *data) {
    ssize_t count = read(fd, data->bytes, sizeof data->bytes);
    if (count < 0 && (errno == EAGAIN || errno == EINTR))
        return true;
    if (count <= 0)
        return false;
    data->start = 0;
    data->end = (size_t)count;
    return true;
}

/** 写出可用缓冲区的一部分，保留剩余字节 */
static bool flush(int fd, struct relay *data) {
    ssize_t count = write(fd, data->bytes + data->start, data->end - data->start);
    if (count < 0 && (errno == EAGAIN || errno == EINTR))
        return true;
    if (count <= 0)
        return false;
    data->start += (size_t)count;
    return true;
}

/** 监督控制通道失联及退出状态，并转发 PTY 原始字节和窗口大小 */
static int supervise(pid_t child, int master) {
    struct relay input = {0}, output = {0};
    bool terminal = master >= 0;
    bool stdin_open = terminal;
    bool master_open = terminal;
    bool done = false;
    bool reaped_all = false;
    bool stopping = false;
    uint8_t resize[4];
    size_t resize_bytes = 0;
    int status = 0;
    if (terminal) {
        nonblock(STDIN_FILENO);
        nonblock(STDOUT_FILENO);
        nonblock(master);
    }

    while (!reaped_all || master_open || output.start != output.end) {
        if (!done) {
            pid_t reaped = waitpid(child, &status, WNOHANG);
            if (reaped == child)
                done = true;
            else if (reaped < 0 && errno != EINTR)
                fail("waitpid");
        }

        if (done && !reaped_all) {
            // 监督器接管被 Bubblewrap 遗留的 PID namespace init，等待其回收后再报告退出
            pid_t adopted;
            do {
                adopted = waitpid(-1, NULL, WNOHANG);
            } while (adopted > 0);
            reaped_all = adopted < 0 && errno == ECHILD;
        }

        struct pollfd poll_io[] = {
            { stopping ? -1 : control_fd, POLLIN, 0 },
            { stdin_open && !done && input.start == input.end ? STDIN_FILENO : -1, POLLIN, 0 },
            { master_open && output.start == output.end ? master : -1, POLLIN, 0 },
            { master_open && input.start != input.end && !done ? master : -1, POLLOUT, 0 },
            { output.start != output.end ? STDOUT_FILENO : -1, POLLOUT, 0 },
        };
        if (reaped_all && !master_open && output.start == output.end)
            break;
        if (poll(poll_io, sizeof poll_io / sizeof *poll_io, 50) < 0) {
            if (errno == EINTR)
                continue;
            fail("poll");
        }
        if (poll_io[0].revents) {
            ssize_t n = read(control_fd, resize + resize_bytes, sizeof resize - resize_bytes);
            if (n <= 0 && !(n < 0 && errno == EINTR)) {
                stopping = true;
                if (!done)
                    kill(child, SIGKILL);
            } else if (n > 0) {
                resize_bytes += (size_t)n;
                if (resize_bytes == sizeof resize) {
                    struct winsize size = {
                        .ws_col = (uint16_t)(resize[0] | resize[1] << 8),
                        .ws_row = (uint16_t)(resize[2] | resize[3] << 8),
                    };
                    if (master_open)
                        ioctl(master, TIOCSWINSZ, &size);
                    resize_bytes = 0;
                }
            }
        }
        if (poll_io[1].revents)
            stdin_open = fill(STDIN_FILENO, &input);
        if (poll_io[2].revents)
            master_open = fill(master, &output);
        if (poll_io[3].revents && !flush(master, &input))
            input.start = input.end;
        if (poll_io[4].revents && !flush(STDOUT_FILENO, &output))
            fail("terminal output");
    }
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

/** 分发可信进程启动与隔离后的 exec 阶段 */
int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--version")) {
        puts("nano-linux-launcher 1");
        return 0;
    }
    if (argc >= 7 && !strcmp(argv[1], "exec"))
        launch_payload(argv + 2);
    if (argc < 9 || strcmp(argv[1], "run") || getuid() == 0) {
        fputs("Nano Linux launcher requires an unprivileged account and a valid launch request.\n", stderr);
        return 125;
    }

    bind_lifetime((pid_t)strtol(argv[2], NULL, 10));
    if (prctl(PR_SET_CHILD_SUBREAPER, 1) < 0)
        fail("PR_SET_CHILD_SUBREAPER");
    bool workspace = !strcmp(argv[3], "workspace");
    bool terminal = !strcmp(argv[4], "pty");
    if ((!workspace && strcmp(argv[3], "host")) || (workspace && terminal))
        return 125;

    pid_t parent = getpid();
    int master = -1;
    struct winsize size = { .ws_col = 80, .ws_row = 24 };
    pid_t child = terminal ? forkpty(&master, NULL, NULL, &size) : fork();
    if (child < 0)
        fail("fork");
    if (child == 0)
        start_bwrap(argv + 5, workspace, terminal, parent);
    close(startup_fd);
    signal(SIGPIPE, SIG_IGN);
    return supervise(child, master);
}
