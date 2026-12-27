package main

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

func findPod(n, nm string) (*running, M) {
	p := st.get(res("pods"), n, nm)
	pods.Lock()
	defer pods.Unlock()
	return pods.m[uid(p)], p
}
func pick(p M, q string) string {
	if q == "" {
		q = str(first(arr(p, "spec", "containers")), "name")
	}
	return q
}

func podLogs(w http.ResponseWriter, r *http.Request, n, nm string) {
	run, p := findPod(n, nm)
	if p == nil {
		fail(w, notFound(res("pods"), nm))
		return
	}
	if run != nil {
		if n, _ := nodeOf(run.node); n.stopped {
			fail(w, n.silent())
			return
		}
	}
	q := r.URL.Query()
	c := pick(p, q.Get("container"))
	if run == nil {
		fail(w, bad("container %q in pod %q is waiting to start", c, nm))
		return
	}
	file := ""
	at := 0
	for i := 0; ; i++ {
		f := fmt.Sprintf("%s/logs/%s.%d", run.dir, c, i)
		if _, err := os.Stat(f); err != nil {
			if file == "" || q.Get("previous") != "true" || i < 2 {
				at = i - 1
			} else {
				at = i - 2
			}
			break
		}
		file = f
	}
	if file == "" {
		fail(w, bad("container %q in pod %q is waiting to start: ContainerCreating", c, nm))
		return
	}
	f, err := os.Open(fmt.Sprintf("%s/logs/%s.%d", run.dir, c, at))
	if err != nil {
		fail(w, err)
		return
	}
	defer f.Close()
	if t, err := strconv.Atoi(q.Get("tailLines")); err == nil {
		tail(f, t)
	}
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(200)
	fl := w.(http.Flusher)
	for {
		run.mu.Lock()
		alive := run.pids[c] != 0 && numOr(run.status[c], 0, "restartCount") == at
		run.mu.Unlock()
		io.Copy(w, f)
		fl.Flush()
		if q.Get("follow") != "true" || !alive || r.Context().Err() != nil {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}
func tail(f *os.File, n int) {
	i, _ := f.Stat()
	at := i.Size()
	b := make([]byte, 8192)
	count := 0
	for at > 0 {
		l := min(at, int64(len(b)))
		at -= l
		f.ReadAt(b[:l], at)
		for k := l - 1; k >= 0; k-- {
			if b[k] == '\n' && at+k != i.Size()-1 {
				if count++; count == n {
					f.Seek(at+k+1, 0)
					return
				}
			}
		}
	}
	f.Seek(0, 0)
	if n == 0 {
		f.Seek(0, 2)
	}
}

// A WebSocket, just what kubectl exec needs.
type socket struct {
	r  *bufio.Reader
	w  io.Writer
	mu sync.Mutex
}

func (s *socket) read() (op byte, data []byte, err error) {
	for {
		h := make([]byte, 2)
		if _, err = io.ReadFull(s.r, h); err != nil {
			return
		}
		n := uint64(h[1] & 127)
		if n == 126 {
			var x uint16
			err = binary.Read(s.r, binary.BigEndian, &x)
			n = uint64(x)
		} else if n == 127 {
			err = binary.Read(s.r, binary.BigEndian, &n)
		}
		if err != nil || n > 16<<20 {
			return 0, nil, io.ErrUnexpectedEOF
		}
		mask := make([]byte, 4)
		if h[1]&128 != 0 {
			io.ReadFull(s.r, mask)
		}
		b := make([]byte, n)
		if _, err = io.ReadFull(s.r, b); err != nil {
			return
		}
		for i := range b {
			b[i] ^= mask[i%4]
		}
		if o := h[0] & 15; o == 9 {
			s.write(10, b)
			continue
		} else if o >= 8 && o != 10 {
			return o, b, io.EOF
		} else if o == 10 {
			continue
		}
		data = append(data, b...)
		if h[0]&128 != 0 {
			return h[0] & 15, data, nil
		}
	}
}
func (s *socket) write(op byte, b []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	h := []byte{128 | op, byte(len(b))}
	if len(b) > 125 {
		h = []byte{128 | op, 126, byte(len(b) >> 8), byte(len(b))}
	}
	_, err := s.w.Write(append(h, b...))
	return err
}
func (s *socket) channel(c byte, b []byte) error { return s.write(2, append([]byte{c}, b...)) }

func podExec(w http.ResponseWriter, r *http.Request, n, nm string) {
	run, p := findPod(n, nm)
	if run == nil {
		fail(w, notFound(res("pods"), nm))
		return
	}
	q := r.URL.Query()
	var proto string
	for _, x := range strings.Split(strings.Join(r.Header.Values("Sec-Websocket-Protocol"), ","), ",") {
		if x = strings.TrimSpace(x); (x == "v5.channel.k8s.io" || x == "v4.channel.k8s.io") && proto != "v5.channel.k8s.io" {
			proto = x
		}
	}
	if proto == "" {
		fail(w, bad("exec needs a WebSocket"))
		return
	}
	var cmd A
	for _, c := range q["command"] {
		cmd = append(cmd, c)
	}
	ctr := pick(p, q.Get("container"))
	s, err := run.execSpec(ctr, cmd)
	if err != nil {
		if _, ok := err.(*apiErr); !ok {
			err = bad("%v", err)
		}
		fail(w, err)
		return
	}
	tty := q.Get("tty") == "true"
	conn, rw, err := w.(http.Hijacker).Hijack()
	if err != nil {
		fail(w, err)
		return
	}
	defer conn.Close()
	k := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\nSec-WebSocket-Protocol: %s\r\n\r\n", base64.StdEncoding.EncodeToString(k[:]), proto)
	ws := &socket{r: rw.Reader, w: conn}
	done := func(err error) {
		v := M{"metadata": M{}, "status": "Success"}
		if err != nil {
			v = M{"metadata": M{}, "status": "Failure", "reason": "InternalError", "message": err.Error()}
			if x, ok := err.(interface{ ExitCode() int }); ok {
				v["reason"], v["details"] = "NonZeroExitCode", M{"causes": A{M{"reason": "ExitCode", "message": strconv.Itoa(x.ExitCode())}}}
				v["message"] = "command terminated with non-zero exit code"
			}
		}
		b, _ := json.Marshal(v)
		ws.channel(3, b)
		ws.write(8, []byte{3, 232})
	}
	s.TTY = tty
	var in, out, errOut *os.File // the container's side
	var toIn, fromOut, fromErr *os.File
	if tty {
		s.Env = append(s.Env, "TERM=xterm-256color")
		toIn, err = os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
		if err == nil {
			unix.IoctlSetPointerInt(int(toIn.Fd()), unix.TIOCSPTLCK, 0)
			var i int
			i, err = unix.IoctlGetInt(int(toIn.Fd()), unix.TIOCGPTN)
			if err == nil {
				in, err = os.OpenFile(fmt.Sprintf("/dev/pts/%d", i), os.O_RDWR|unix.O_NOCTTY, 0)
			}
		}
		out, errOut, fromOut = in, in, toIn
	} else {
		in, toIn, _ = os.Pipe()
		fromOut, out, _ = os.Pipe()
		fromErr, errOut, _ = os.Pipe()
	}
	if err != nil {
		done(err)
		return
	}
	c, err := start(s, "", cgroot+"/"+uid(p)+"/"+ctr, in, out, errOut)
	in.Close()
	if !tty {
		out.Close()
		errOut.Close()
	}
	if err != nil {
		done(err)
		return
	}
	var wg sync.WaitGroup
	pipe := func(ch byte, f *os.File) {
		defer wg.Done()
		b := make([]byte, 30000)
		for {
			n, err := f.Read(b)
			if n > 0 {
				ws.channel(ch, b[:n])
			}
			if err != nil {
				return
			}
		}
	}
	wg.Add(1)
	go pipe(1, fromOut)
	if fromErr != nil {
		wg.Add(1)
		go pipe(2, fromErr)
	}
	if q.Get("stdin") != "true" && !tty {
		toIn.Close()
	}
	go func() {
		for {
			_, b, err := ws.read()
			if err != nil {
				c.Process.Kill()
				return
			}
			if len(b) == 0 {
				continue
			}
			switch b[0] {
			case 0:
				toIn.Write(b[1:])
			case 4:
				var z struct{ Width, Height uint16 }
				if json.NewDecoder(bytes.NewReader(b[1:])).Decode(&z) == nil && tty {
					unix.IoctlSetWinsize(int(toIn.Fd()), unix.TIOCSWINSZ, &unix.Winsize{Row: z.Height, Col: z.Width})
				}
			case 255:
				if len(b) > 1 && b[1] == 0 && !tty {
					toIn.Close()
				}
			}
		}
	}()
	err = c.Wait()
	wg.Wait()
	done(err)
	time.Sleep(50 * time.Millisecond)
	toIn.Close()
}
