package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"github.com/vishvananda/netns"
	"golang.org/x/sys/unix"
)

// What a container's first process needs to know; it gets it as JSON on fd 3.
type spec struct {
	Lower, Work, Root    string
	Mounts               []mount
	Args, Env            []string
	Cwd, User, Host      string
	Group                int
	Groups               []int
	Privileged, ReadOnly bool
	NoNewPrivs, TTY      bool
	CapAdd, CapDrop      []string
	EtcHosts, Resolv     string
	Enter                int // exec: join the namespaces of this process
}
type mount struct {
	From, To string
	RO       bool
	Tmpfs    bool
}

const childArg = "container-init"

// start runs a container's process in the network of its pod.
func start(s *spec, ns string, cg string, in, out, errOut *os.File) (*exec.Cmd, error) {
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	er, ew, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer er.Close()
	c := exec.Command("/proc/self/exe", childArg)
	c.Stdin, c.Stdout, c.Stderr = in, out, errOut
	c.ExtraFiles = []*os.File{r, ew}
	c.Env = []string{"GOMAXPROCS=1", "GOGC=off"}
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if s.TTY {
		c.SysProcAttr.Setctty = true
	}
	if s.Enter == 0 {
		c.SysProcAttr.Cloneflags = syscall.CLONE_NEWNS | syscall.CLONE_NEWPID | syscall.CLONE_NEWUTS | syscall.CLONE_NEWIPC
	}
	if _, err := os.Stat(cg + "/cgroup.procs"); err != nil {
		// no cgroup v2: the container runs without limits
	} else if f, err := os.Open(cg); err == nil {
		c.SysProcAttr.UseCgroupFD, c.SysProcAttr.CgroupFD = true, int(f.Fd())
		defer f.Close()
	}
	done := make(chan error)
	go func() { // a thread of its own, that ends with this function
		runtime.LockOSThread()
		if ns != "" {
			h, err := netns.GetFromPath(ns)
			if err == nil {
				err = netns.Set(h)
				h.Close()
			}
			if err != nil {
				done <- fmt.Errorf("network of the pod: %w", err)
				return
			}
		}
		if s.Enter != 0 { // a new process in the pid namespace of the container
			f, err := os.Open(fmt.Sprintf("/proc/%d/ns/pid", s.Enter))
			if err == nil {
				err = unix.Setns(int(f.Fd()), unix.CLONE_NEWPID)
				f.Close()
			}
			if err != nil {
				done <- err
				return
			}
		}
		done <- c.Start()
	}()
	err = <-done
	r.Close()
	ew.Close()
	if err != nil {
		w.Close()
		return nil, err
	}
	json.NewEncoder(w).Encode(s)
	w.Close()
	b := make([]byte, 4096)
	if n, _ := er.Read(b); n > 0 { // closes without a word once the program starts
		c.Wait()
		return nil, fmt.Errorf("%s", b[:n])
	}
	return c, nil
}

var defaultCaps = "CHOWN DAC_OVERRIDE FSETID FOWNER MKNOD NET_RAW SETGID SETUID SETFCAP SETPCAP NET_BIND_SERVICE SYS_CHROOT KILL AUDIT_WRITE"
var capNames = strings.Fields("CHOWN DAC_OVERRIDE DAC_READ_SEARCH FOWNER FSETID KILL SETGID SETUID SETPCAP LINUX_IMMUTABLE NET_BIND_SERVICE NET_BROADCAST NET_ADMIN NET_RAW IPC_LOCK IPC_OWNER SYS_MODULE SYS_RAWIO SYS_CHROOT SYS_PTRACE SYS_PACCT SYS_ADMIN SYS_BOOT SYS_NICE SYS_RESOURCE SYS_TIME SYS_TTY_CONFIG MKNOD LEASE AUDIT_WRITE AUDIT_CONTROL SETFCAP MAC_OVERRIDE MAC_ADMIN SYSLOG WAKE_ALARM BLOCK_SUSPEND AUDIT_READ PERFMON BPF CHECKPOINT_RESTORE")

func containerInit() {
	runtime.LockOSThread()
	report := os.NewFile(4, "report")
	unix.CloseOnExec(4)
	die := func(what string, err error) {
		if err != nil {
			fmt.Fprintf(report, "%s: %v", what, err)
			os.Exit(127)
		}
	}
	var s spec
	in := os.NewFile(3, "spec")
	die("spec", json.NewDecoder(in).Decode(&s))
	in.Close()
	if s.Enter != 0 {
		for _, n := range []string{"ipc", "uts", "mnt"} {
			f, err := os.Open(fmt.Sprintf("/proc/%d/ns/%s", s.Enter, n))
			die("namespace", err)
			if n == "mnt" {
				die("unshare", unix.Unshare(unix.CLONE_FS))
			}
			die("join "+n, unix.Setns(int(f.Fd()), 0))
			f.Close()
		}
	} else {
		die("mounts", unix.Mount("", "/", "", unix.MS_REC|unix.MS_PRIVATE, ""))
		die("overlay", unix.Mount("overlay", s.Root, "overlay", 0, fmt.Sprintf("lowerdir=%s,upperdir=%s/upper,workdir=%s/work", s.Lower, s.Work, s.Work)))
		in := func(p string) string { // links of the image stay inside of the image
			r := s.Root
			for _, e := range strings.Split(filepath.Clean(p), "/") {
				n := filepath.Join(r, e)
				for i := 0; i < 20; i++ {
					l, err := os.Readlink(n)
					if err != nil {
						break
					}
					if filepath.IsAbs(l) {
						n = filepath.Join(s.Root, l)
					} else {
						n = filepath.Join(s.Root, filepath.Join("/", strings.TrimPrefix(filepath.Dir(n), s.Root), l))
					}
				}
				r = n
			}
			return r
		}
		mnt := func(src, to, typ string, fl uintptr, data string) {
			os.MkdirAll(in(to), 0o755)
			die("mount "+to, unix.Mount(src, in(to), typ, fl, data))
		}
		std := uintptr(unix.MS_NOSUID | unix.MS_NODEV | unix.MS_NOEXEC)
		mnt("proc", "/proc", "proc", std, "")
		mnt("tmpfs", "/dev", "tmpfs", unix.MS_NOSUID, "mode=755,size=64k")
		for i, d := range []string{"null", "zero", "full", "random", "urandom", "tty"} {
			minor := []uint32{3, 5, 7, 8, 9, 0}[i]
			maj := uint32(1)
			if d == "tty" {
				maj = 5
			}
			p := in("/dev") + "/" + d
			if unix.Mknod(p, unix.S_IFCHR|0o666, int(unix.Mkdev(maj, minor))) == nil {
				os.Chmod(p, 0o666)
			} else {
				os.WriteFile(p, nil, 0o666)
				unix.Mount("/dev/"+d, p, "", unix.MS_BIND, "")
			}
		}
		for a, b := range map[string]string{"fd": "/proc/self/fd", "stdin": "/proc/self/fd/0", "stdout": "/proc/self/fd/1", "stderr": "/proc/self/fd/2", "ptmx": "pts/ptmx"} {
			os.Symlink(b, in("/dev")+"/"+a)
		}
		mnt("devpts", "/dev/pts", "devpts", unix.MS_NOSUID|unix.MS_NOEXEC, "newinstance,ptmxmode=0666,mode=0620")
		mnt("shm", "/dev/shm", "tmpfs", std, "mode=1777,size=64m")
		os.MkdirAll(in("/sys"), 0o755)
		if unix.Mount("sysfs", in("/sys"), "sysfs", std|unix.MS_RDONLY, "") != nil && s.Privileged {
			unix.Mount("/sys", in("/sys"), "", unix.MS_BIND|unix.MS_REC, "")
		}
		file := func(to, text string) {
			p := in(to)
			os.MkdirAll(filepath.Dir(p), 0o755)
			os.WriteFile(p, []byte(text), 0o644)
		}
		file("/etc/hosts", s.EtcHosts)
		file("/etc/resolv.conf", s.Resolv)
		file("/etc/hostname", s.Host+"\n")
		for _, m := range s.Mounts {
			if m.Tmpfs {
				mnt("tmpfs", m.To, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, "mode=1777")
				continue
			}
			i, err := os.Stat(m.From)
			die("volume", err)
			to := in(m.To)
			if i.IsDir() {
				os.MkdirAll(to, 0o755)
			} else if _, err := os.Stat(to); err != nil {
				os.MkdirAll(filepath.Dir(to), 0o755)
				os.WriteFile(to, nil, 0o644)
			}
			die("mount "+m.To, unix.Mount(m.From, to, "", unix.MS_BIND|unix.MS_REC, ""))
			if m.RO {
				unix.Mount("", to, "", unix.MS_BIND|unix.MS_REMOUNT|unix.MS_RDONLY, "")
			}
		}
		unix.Sethostname([]byte(s.Host))
		if !s.Privileged {
			for _, p := range []string{"/proc/sys", "/proc/sysrq-trigger", "/proc/irq", "/proc/bus"} {
				if unix.Mount(in(p), in(p), "", unix.MS_BIND|unix.MS_REC, "") == nil {
					unix.Mount("", in(p), "", unix.MS_BIND|unix.MS_REMOUNT|unix.MS_RDONLY, "")
				}
			}
			for _, p := range []string{"/proc/kcore", "/proc/keys", "/proc/timer_list"} {
				unix.Mount("/dev/null", in(p), "", unix.MS_BIND, "")
			}
		}
		die("chdir", os.Chdir(s.Root))
		die("pivot", unix.PivotRoot(".", "."))
		die("old root", unix.Unmount(".", unix.MNT_DETACH))
		die("chdir", os.Chdir("/"))
		if s.ReadOnly {
			die("read-only", unix.Mount("", "/", "", unix.MS_BIND|unix.MS_REMOUNT|unix.MS_RDONLY, ""))
		}
	}
	u, g, home, groups := lookup(s.User)
	if s.Group >= 0 {
		g = s.Group
	}
	if !s.Privileged {
		keep := map[string]bool{}
		for _, c := range strings.Fields(defaultCaps) {
			keep[c] = true
		}
		for _, c := range s.CapDrop {
			if c == "ALL" {
				keep = map[string]bool{}
			}
			delete(keep, strings.TrimPrefix(c, "CAP_"))
		}
		for _, c := range s.CapAdd {
			keep[strings.TrimPrefix(c, "CAP_")] = true
			for _, x := range capNames {
				keep[x] = keep[x] || c == "ALL"
			}
		}
		var bits [2]uint32
		for i, c := range capNames {
			if keep[c] {
				bits[i/32] |= 1 << (i % 32)
			} else {
				unix.Prctl(unix.PR_CAPBSET_DROP, uintptr(i), 0, 0, 0)
			}
		}
		defer func() {}()
		capBits = &bits
	}
	for _, x := range s.Groups {
		groups = append(groups, x)
	}
	if home != "" {
		has := false
		for _, e := range s.Env {
			has = has || strings.HasPrefix(e, "HOME=")
		}
		if !has {
			s.Env = append(s.Env, "HOME="+home)
		}
	}
	if s.Cwd != "" {
		os.MkdirAll(s.Cwd, 0o755)
		die("workingDir", os.Chdir(s.Cwd))
	}
	if s.TTY && s.Enter == 0 {
		unix.Fchown(0, u, g)
	}
	os.Clearenv()
	for _, e := range s.Env {
		k, v, _ := strings.Cut(e, "=")
		os.Setenv(k, v)
	}
	die("groups", rawGroups(groups))
	_, _, e := unix.RawSyscall(unix.SYS_SETRESGID, uintptr(g), uintptr(g), uintptr(g))
	die("group", eno(e))
	_, _, e = unix.RawSyscall(unix.SYS_SETRESUID, uintptr(u), uintptr(u), uintptr(u))
	die("user", eno(e))
	if capBits != nil && u == 0 {
		h := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
		d := [2]unix.CapUserData{{Effective: capBits[0], Permitted: capBits[0]}, {Effective: capBits[1], Permitted: capBits[1]}}
		die("capabilities", unix.Capset(&h, &d[0]))
	}
	if s.NoNewPrivs {
		unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
	}
	p, err := exec.LookPath(s.Args[0])
	if err != nil {
		fmt.Fprintf(report, "exec: %q: executable file not found in $PATH", s.Args[0])
		os.Exit(127)
	}
	die("exec "+p, unix.Exec(p, s.Args, os.Environ()))
}

var capBits *[2]uint32

func eno(e syscall.Errno) error {
	if e != 0 {
		return e
	}
	return nil
}
func rawGroups(g []int) error { return unix.Setgroups(g) }

// lookup reads the user from the files of the image.
func lookup(user string) (u, g int, home string, groups []int) {
	n, grp, _ := strings.Cut(user, ":")
	if n == "" {
		n = "0"
	}
	u, err := strconv.Atoi(n)
	home = "/"
	b, _ := os.ReadFile("/etc/passwd")
	for _, l := range strings.Split(string(b), "\n") {
		if f := strings.Split(l, ":"); len(f) > 5 && (f[0] == n || err == nil && f[2] == n) {
			u, _ = strconv.Atoi(f[2])
			g, _ = strconv.Atoi(f[3])
			n, home = f[0], f[5]
			break
		}
	}
	b, _ = os.ReadFile("/etc/group")
	for _, l := range strings.Split(string(b), "\n") {
		if f := strings.Split(l, ":"); len(f) > 3 {
			i, _ := strconv.Atoi(f[2])
			if f[0] == grp {
				grp = f[2]
			}
			for _, m := range strings.Split(f[3], ",") {
				if m == n {
					groups = append(groups, i)
				}
			}
		}
	}
	if x, err := strconv.Atoi(grp); err == nil {
		g = x
	}
	return
}
