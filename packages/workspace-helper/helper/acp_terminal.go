package main

import (
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"

	"golang.org/x/sys/unix"
)

func acpTerminalFilter() ([]unix.SockFilter, error) {
	var arch uint32
	switch runtime.GOARCH {
	case "amd64":
		arch = unix.AUDIT_ARCH_X86_64
	case "arm64":
		arch = unix.AUDIT_ARCH_AARCH64
	default:
		return nil, fmt.Errorf("unsupported ACP sandbox architecture")
	}
	// Verify architecture, reject x32 syscall numbers, then deny network/IPC socket
	// creation and io_uring (which could perform a socket operation indirectly).
	code := []unix.SockFilter{
		{Code: unix.BPF_LD | unix.BPF_W | unix.BPF_ABS, K: 4},
		{Code: unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, Jt: 1, K: arch},
		{Code: unix.BPF_RET | unix.BPF_K, K: unix.SECCOMP_RET_KILL_PROCESS},
		{Code: unix.BPF_LD | unix.BPF_W | unix.BPF_ABS},
		{Code: unix.BPF_JMP | unix.BPF_JGE | unix.BPF_K, Jf: 1, K: 0x40000000},
		{Code: unix.BPF_RET | unix.BPF_K, K: unix.SECCOMP_RET_KILL_PROCESS},
	}
	for _, number := range []uint32{unix.SYS_SOCKET, unix.SYS_SOCKETPAIR, unix.SYS_IO_URING_SETUP} {
		code = append(code, unix.SockFilter{Code: unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, Jf: 1, K: number}, unix.SockFilter{Code: unix.BPF_RET | unix.BPF_K, K: unix.SECCOMP_RET_ERRNO | uint32(unix.EPERM)})
	}
	return append(code, unix.SockFilter{Code: unix.BPF_RET | unix.BPF_K, K: unix.SECCOMP_RET_ALLOW}), nil
}

func runACPTerminal(args []string) error {
	if os.Geteuid() == 0 || len(args) < 2 {
		return fmt.Errorf("ACP terminal requires a command and the unprivileged Workspace user")
	}
	cwd := filepath.Clean(args[0])
	relative, err := filepath.Rel("/work", cwd)
	if err != nil || !filepath.IsLocal(relative) {
		return fmt.Errorf("ACP terminal working directory must be under /work")
	}
	code, err := acpTerminalFilter()
	if err != nil {
		return err
	}
	fd, err := unix.MemfdCreate("acp-seccomp", unix.MFD_CLOEXEC)
	if err != nil {
		return err
	}
	policy := os.NewFile(uintptr(fd), "acp-seccomp")
	defer policy.Close()
	if err = binary.Write(policy, binary.NativeEndian, code); err != nil {
		return err
	}
	if _, err = policy.Seek(0, 0); err != nil {
		return err
	}
	flags := []string{
		"--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
		"--clearenv", "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--setenv", "HOME", "/work", "--setenv", "TERM", "xterm-256color",
		"--dev", "/dev", "--dir", "/tmp", "--setenv", "TMPDIR", "/work", "--bind", "/work", "/work",
	}
	for _, path := range []string{"/usr/bin", "/usr/sbin", "/usr/lib", "/usr/lib64", "/usr/local/bin", "/usr/local/lib", "/bin", "/sbin", "/lib", "/lib64"} {
		flags = append(flags, "--ro-bind-try", path, path)
	}
	flags = append(flags, "--remount-ro", "/", "--chdir", cwd, "--seccomp", "3", "--")
	command := exec.Command("/usr/bin/bwrap", append(flags, args[1:]...)...)
	command.Env = []string{"PATH=/usr/bin:/bin"}
	command.ExtraFiles = []*os.File{policy}
	command.Stdin = os.Stdin
	command.Stdout = os.Stdout
	command.Stderr = os.Stderr
	if err := command.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok && exit.ExitCode() >= 0 {
			os.Exit(exit.ExitCode())
		}
		return err
	}
	return nil
}
