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
	"math"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"regexp"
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
	var out io.Writer = w
	left := int64(math.MaxInt64)
	if l, err := strconv.ParseInt(q.Get("limitBytes"), 10, 64); err == nil && l > 0 {
		left = l
	}
	flush := func() {}
	if proto := protocol(r, "binary.k8s.io"); proto != "" {
		ws, conn, err := upgrade(w, r, proto)
		if err != nil {
			fail(w, err)
			return
		}
		defer conn.Close()
		defer ws.write(8, []byte{3, 232})
		out = frames{ws}
	} else {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(200)
		flush = w.(http.Flusher).Flush
	}
	for {
		run.mu.Lock()
		alive := run.pids[c] != 0 && numOr(run.status[c], 0, "restartCount") == at
		run.mu.Unlock()
		l, err := io.Copy(out, io.LimitReader(f, left))
		if left -= l; err != nil || left == 0 {
			return
		}
		flush()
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

// frames writes each piece as a message.
type frames struct{ *socket }

func (f frames) Write(b []byte) (int, error) {
	for at := 0; at < len(b); at += 30000 {
		if err := f.write(2, b[at:min(at+30000, len(b))]); err != nil {
			return at, err
		}
	}
	return len(b), nil
}

// protocol is the first of these that the client's WebSocket speaks.
func protocol(r *http.Request, ours ...string) string {
	for _, o := range ours {
		for _, x := range strings.Split(strings.Join(r.Header.Values("Sec-Websocket-Protocol"), ","), ",") {
			if strings.TrimSpace(x) == o {
				return o
			}
		}
	}
	return ""
}
func upgrade(w http.ResponseWriter, r *http.Request, proto string) (*socket, net.Conn, error) {
	conn, rw, err := w.(http.Hijacker).Hijack()
	if err != nil {
		return nil, nil, err
	}
	k := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\nSec-WebSocket-Protocol: %s\r\n\r\n", base64.StdEncoding.EncodeToString(k[:]), proto)
	return &socket{r: rw.Reader, w: conn}, conn, nil
}

var rooted = regexp.MustCompile(`((?:href|src|action)\s*=\s*["'])/([^/"'])`)

// forward passes a request on to a pod or a service: NAME, NAME:PORT or SCHEME:NAME:PORT, and what comes after /proxy.
func forward(w http.ResponseWriter, r *http.Request, n, plural, nm, path string) {
	scheme, port := "http", ""
	if f := strings.Split(nm, ":"); len(f) == 3 {
		scheme, nm, port = or(f[0], "http"), f[1], f[2]
	} else if len(f) == 2 {
		nm, port = f[0], f[1]
	}
	if err := authorize(who(r), access{verb: verbOf(r, nm, "proxy"), resource: plural + "/proxy", ns: n, name: nm}); err != nil {
		fail(w, err)
		return
	}
	o := st.get(res(plural), n, nm)
	if o == nil {
		fail(w, notFound(res(plural), nm))
		return
	}
	ip := str(o, "status", "podIP")
	var ports A
	if plural == "pods" {
		for _, c := range arr(o, "spec", "containers") {
			ports = append(ports, arr(c, "ports")...)
		}
		if port == "" {
			port = strconv.Itoa(numOr(first(ports), 80, "containerPort"))
		}
	} else { // straight to a pod, as the service would
		sub := first(arr(st.get(res("endpoints"), n, nm), "subsets"))
		ip = str(first(arr(sub, "addresses")), "ip")
		for i, p := range arr(o, "spec", "ports") {
			if port == "" || port == str(p, "name") || port == strconv.Itoa(numOr(p, 0, "port")) {
				if ps := arr(sub, "ports"); i < len(ps) {
					port = strconv.Itoa(numOr(ps[i], 0, "port"))
				}
				break
			}
		}
	}
	if ip == "" {
		fail(w, &apiErr{503, "ServiceUnavailable", fmt.Sprintf("no endpoints available for %q", nm)})
		return
	}
	if path == "" && !strings.HasSuffix(r.URL.Path, "/") && (r.Method == "GET" || r.Method == "HEAD") { // so that relative links work
		to := r.URL.Path + "/"
		if r.URL.RawQuery != "" {
			to += "?" + r.URL.RawQuery
		}
		w.Header().Set("Location", to)
		w.WriteHeader(301)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/") && path != "" {
		path += "/"
	}
	prefix := strings.TrimSuffix(strings.TrimSuffix(r.URL.Path, "/"), "/"+strings.Trim(path, "/"))
	links := func(a *http.Response) error { // the page's own links lead through here too
		if l := a.Header.Get("Location"); strings.HasPrefix(l, "/") {
			a.Header.Set("Location", prefix+l)
		}
		if !strings.HasPrefix(a.Header.Get("Content-Type"), "text/html") || a.Header.Get("Content-Encoding") != "" {
			return nil
		}
		b, err := io.ReadAll(a.Body)
		a.Body.Close()
		b = rooted.ReplaceAll(b, []byte("${1}"+prefix+"/${2}"))
		a.Body, a.ContentLength = io.NopCloser(bytes.NewReader(b)), int64(len(b))
		a.Header.Set("Content-Length", strconv.Itoa(len(b)))
		return err
	}
	(&httputil.ReverseProxy{ModifyResponse: links, Transport: probeHTTP.Transport, FlushInterval: -1, Rewrite: func(q *httputil.ProxyRequest) {
		q.Out.URL.Scheme, q.Out.URL.Host, q.Out.URL.Path, q.Out.URL.RawPath, q.Out.Host = scheme, net.JoinHostPort(ip, port), "/"+path, "", ""
		q.Out.Header.Del("Accept-Encoding")
		q.Out.Header.Del("Authorization") // the pod isn't told who asks
	}, ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
		fail(w, &apiErr{503, "ServiceUnavailable", "error trying to reach the pod: " + err.Error()})
	}}).ServeHTTP(w, r)
}

func podExec(w http.ResponseWriter, r *http.Request, n, nm string) {
	run, p := findPod(n, nm)
	if run == nil {
		fail(w, notFound(res("pods"), nm))
		return
	}
	q := r.URL.Query()
	proto := protocol(r, "v5.channel.k8s.io", "v4.channel.k8s.io", "channel.k8s.io")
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
	ws, conn, err := upgrade(w, r, proto)
	if err != nil {
		fail(w, err)
		return
	}
	defer conn.Close()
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
		if proto != "channel.k8s.io" { // the first version has no status
			ws.channel(3, b)
		} else if err != nil {
			ws.channel(3, []byte(err.Error()))
		}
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
