package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/vishvananda/netlink"
	"github.com/vishvananda/netns"
	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/sys/unix"
)

const (
	hostIP = "10.42.0.1"
	dnsIP  = "10.96.0.10"
	apiIP  = "10.96.0.1"
	bridge = "mini0"
)

func setupBridge() error {
	b := &netlink.Bridge{LinkAttrs: netlink.LinkAttrs{Name: bridge}}
	if err := netlink.LinkAdd(b); err != nil && !os.IsExist(err) {
		return fmt.Errorf("bridge: %w", err)
	}
	l, err := netlink.LinkByName(bridge)
	if err != nil {
		return err
	}
	a, _ := netlink.ParseAddr(hostIP + "/16")
	netlink.AddrReplace(l, a)
	netlink.LinkSetUp(l)
	os.WriteFile("/proc/sys/net/ipv4/ip_forward", []byte("1"), 0)
	if p, err := exec.LookPath("iptables"); err == nil { // the way out, where there is one
		exec.Command(p, "-t", "nat", "-A", "POSTROUTING", "-s", "10.42.0.0/16", "!", "-o", bridge, "-j", "MASQUERADE").Run()
	}
	addServiceIP(apiIP)
	addServiceIP(dnsIP)
	return nil
}

// The addresses of services belong to this machine, and the proxies below listen on them: no iptables.
func addServiceIP(ip string) {
	l, err := netlink.LinkByName("lo")
	if err == nil {
		a, _ := netlink.ParseAddr(ip + "/32")
		netlink.AddrReplace(l, a)
	}
}
func dropServiceIP(ip string) {
	if l, err := netlink.LinkByName("lo"); err == nil {
		a, _ := netlink.ParseAddr(ip + "/32")
		netlink.AddrDel(l, a)
	}
}

var ips = struct {
	sync.Mutex
	used map[int]bool
	next map[int]int
}{used: map[int]bool{}, next: map[int]int{}}

// podNetwork makes a network namespace that lives as a file, so no pod needs a pause container.
func podNetwork(file string, node int) (ip string, err error) {
	ips.Lock()
	n := ips.next[node] // the last part of the address, less 2
	for ips.used[node<<8+n+2] {
		n = (n + 1) % 253
	}
	ips.next[node] = (n + 1) % 253
	n += node<<8 + 2
	ips.used[n] = true
	ips.Unlock()
	ip = fmt.Sprintf("10.42.%d.%d", node, n&255)
	done := make(chan error)
	go func() {
		runtime.LockOSThread() // never unlocked: the thread goes with the namespace
		done <- func() error {
			host, err := netns.Get()
			if err != nil {
				return err
			}
			defer host.Close()
			if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
				return err
			}
			os.WriteFile(file, nil, 0o600)
			if err := unix.Mount(fmt.Sprintf("/proc/self/task/%d/ns/net", unix.Gettid()), file, "", unix.MS_BIND, ""); err != nil {
				return err
			}
			if lo, err := netlink.LinkByName("lo"); err == nil {
				netlink.LinkSetUp(lo)
			}
			hh, err := netlink.NewHandleAt(host, unix.NETLINK_ROUTE)
			if err != nil {
				return err
			}
			defer hh.Close()
			br, err := hh.LinkByName(bridge)
			if err != nil {
				return err
			}
			hn := fmt.Sprintf("veth%d", n)
			if old, err := hh.LinkByName(hn); err == nil {
				hh.LinkDel(old)
			}
			v := &netlink.Veth{LinkAttrs: netlink.LinkAttrs{Name: "eth0"}, PeerName: hn, PeerNamespace: netlink.NsFd(int(host))}
			if err := netlink.LinkAdd(v); err != nil {
				return fmt.Errorf("veth: %w", err)
			}
			p, err := hh.LinkByName(hn)
			if err != nil {
				return err
			}
			hh.LinkSetMaster(p, br)
			hh.LinkSetUp(p)
			e, err := netlink.LinkByName("eth0")
			if err != nil {
				return err
			}
			a, _ := netlink.ParseAddr(ip + "/16")
			if err := netlink.AddrAdd(e, a); err != nil {
				return err
			}
			netlink.LinkSetUp(e)
			return netlink.RouteAdd(&netlink.Route{Gw: net.ParseIP(hostIP)})
		}()
	}()
	return ip, <-done
}
func podNumber(ip string) int {
	var a, b int
	fmt.Sscanf(ip, "10.42.%d.%d", &a, &b)
	return a<<8 + b
}

// podLink plugs a pod's cable in, or pulls it.
func podLink(ip string, up bool) {
	l, err := netlink.LinkByName(fmt.Sprintf("veth%d", podNumber(ip)))
	if err != nil {
		return
	}
	if up {
		netlink.LinkSetUp(l)
	} else {
		netlink.LinkSetDown(l)
	}
}

// bridgeIP gives the machine the address of one of its nodes, or takes it away.
func bridgeIP(ip string, up bool) {
	l, err := netlink.LinkByName(bridge)
	if err != nil || ip == hostIP {
		return
	}
	a, _ := netlink.ParseAddr(ip + "/32")
	if up {
		netlink.AddrReplace(l, a)
	} else {
		netlink.AddrDel(l, a)
	}
}
func dropNetwork(file, ip string) {
	unix.Unmount(file, unix.MNT_DETACH)
	os.Remove(file)
	n := podNumber(ip)
	ips.Lock()
	delete(ips.used, n)
	ips.Unlock()
}

type proxy struct {
	l    net.Listener
	u    net.PacketConn
	svc  string
	port int
	n    int
}

var proxies = map[string]*proxy{}
var svcIPs = map[string]bool{}

func syncNetwork() {
	want := map[string]*proxy{}
	ipsNow := map[string]bool{}
	for _, s := range st.list(res("services"), "") {
		ip := str(s, "spec", "clusterIP")
		if ip == "" || ip == "None" || ip == apiIP || ip == dnsIP {
			continue
		}
		ipsNow[ip] = true
		if !svcIPs[ip] {
			addServiceIP(ip)
			svcIPs[ip] = true
		}
		for i, p := range arr(s, "spec", "ports") {
			proto := strings.ToLower(or(str(p, "protocol"), "TCP"))
			if proto != "tcp" && proto != "udp" {
				continue
			}
			k := key(ns(s), name(s))
			want[fmt.Sprintf("%s/%s:%d", proto, ip, numOr(p, 0, "port"))] = &proxy{svc: k, n: i}
			if np, ok := num(p, "nodePort"); ok {
				want[fmt.Sprintf("%s/0.0.0.0:%d", proto, np)] = &proxy{svc: k, n: i}
			}
		}
	}
	for a, p := range proxies {
		if w := want[a]; w == nil || w.svc != p.svc || w.n != p.n {
			p.close()
			delete(proxies, a)
		}
	}
	for ip := range svcIPs {
		if !ipsNow[ip] {
			dropServiceIP(ip)
			delete(svcIPs, ip)
		}
	}
	for a, p := range want {
		if proxies[a] != nil {
			continue
		}
		proto, at, _ := strings.Cut(a, "/")
		if proto == "udp" {
			u, err := net.ListenPacket("udp4", at)
			if err != nil {
				continue
			}
			p.u = u
			proxies[a] = p
			go p.runUDP()
			continue
		}
		l, err := net.Listen("tcp4", at)
		if err != nil {
			continue
		}
		p.l = l
		proxies[a] = p
		go p.run()
	}
}

var turn uint32

// backend is the pod that a client's connection goes to: each in turn, or always the same if the service says so.
func (p *proxy) backend(from net.Addr) string {
	n, nm, _ := strings.Cut(p.svc, "/")
	s := st.get(res("services"), n, nm)
	ports := arr(s, "spec", "ports")
	if p.n >= len(ports) {
		return ""
	}
	var to []string
	for _, e := range st.list(res("endpointslices"), n) {
		if str(e, "metadata", "labels", "kubernetes.io/service-name") != nm {
			continue
		}
		for _, q := range arr(e, "ports") {
			if str(q, "name") != str(ports[p.n], "name") || or(str(q, "protocol"), "TCP") != or(str(ports[p.n], "protocol"), "TCP") {
				continue
			}
			for _, x := range arr(e, "endpoints") {
				if get(x, "conditions", "ready") != false {
					for _, ip := range arr(x, "addresses") {
						to = append(to, fmt.Sprintf("%s:%d", ip, numOr(q, 0, "port")))
					}
				}
			}
		}
	}
	if len(to) == 0 {
		return ""
	}
	if str(s, "spec", "sessionAffinity") == "ClientIP" {
		ip, _, _ := net.SplitHostPort(from.String())
		sort.Strings(to)
		var h uint32
		for _, c := range ip {
			h = h*31 + uint32(c)
		}
		return to[int(h%uint32(len(to)))]
	}
	return to[int(atomic.AddUint32(&turn, 1))%len(to)]
}

func (p *proxy) close() {
	if p.l != nil {
		p.l.Close()
	}
	if p.u != nil {
		p.u.Close()
	}
}

// runUDP keeps a connection to a pod for each client, until nothing came for a while.
func (p *proxy) runUDP() {
	var mu sync.Mutex
	open := map[string]net.Conn{}
	buf := make([]byte, 65535)
	for {
		n, from, err := p.u.ReadFrom(buf)
		if err != nil {
			return
		}
		mu.Lock()
		c := open[from.String()]
		mu.Unlock()
		if c == nil {
			to := p.backend(from)
			if to == "" {
				continue
			}
			if c, err = net.Dial("udp4", to); err != nil {
				continue
			}
			mu.Lock()
			open[from.String()] = c
			mu.Unlock()
			go func() {
				b := make([]byte, 65535)
				for {
					c.SetReadDeadline(time.Now().Add(30 * time.Second))
					n, err := c.Read(b)
					if err != nil {
						break
					}
					p.u.WriteTo(b[:n], from)
				}
				c.Close()
				mu.Lock()
				delete(open, from.String())
				mu.Unlock()
			}()
		}
		c.Write(buf[:n])
	}
}

func (p *proxy) run() {
	for {
		c, err := p.l.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			to := p.backend(c.RemoteAddr())
			if to == "" {
				if t, ok := c.(*net.TCPConn); ok {
					t.SetLinger(0)
				}
				return
			}
			b, err := net.DialTimeout("tcp4", to, 5*time.Second)
			if err != nil {
				return
			}
			defer b.Close()
			go func() { io.Copy(b, c); b.(*net.TCPConn).CloseWrite() }()
			io.Copy(c, b)
		}()
	}
}
func first(a A) any {
	if len(a) > 0 {
		return a[0]
	}
	return nil
}

// Names of services and pods; everything else goes to the resolver of the machine.
func serveDNS() {
	u, err := net.ListenPacket("udp4", dnsIP+":53")
	if err != nil {
		fmt.Fprintln(os.Stderr, "dns:", err)
		return
	}
	up := ""
	if b, _ := os.ReadFile("/etc/resolv.conf"); true {
		for _, l := range strings.Split(string(b), "\n") {
			if f := strings.Fields(l); len(f) > 1 && f[0] == "nameserver" && up == "" {
				up = f[1]
			}
		}
	}
	if l, err := net.Listen("tcp4", dnsIP+":53"); err == nil {
		go func() {
			for {
				c, err := l.Accept()
				if err != nil {
					return
				}
				go func() { // each message has its length before it
					defer c.Close()
					for {
						c.SetDeadline(time.Now().Add(10 * time.Second))
						var n uint16
						if binary.Read(c, binary.BigEndian, &n) != nil {
							return
						}
						q := make([]byte, n)
						if _, err := io.ReadFull(c, q); err != nil {
							return
						}
						a := answer(q, up)
						if a == nil {
							return
						}
						c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(a))), a...))
					}
				}()
			}
		}()
	}
	buf := make([]byte, 1500)
	for {
		n, from, err := u.ReadFrom(buf)
		if err != nil {
			return
		}
		m := append([]byte(nil), buf[:n]...)
		go func() {
			if a := answer(m, up); a != nil {
				u.WriteTo(a, from)
			}
		}()
	}
}
func answer(q []byte, up string) []byte {
	var p dnsmessage.Parser
	h, err := p.Start(q)
	if err != nil {
		return nil
	}
	x, err := p.Question()
	if err != nil {
		return nil
	}
	nm := strings.ToLower(strings.TrimSuffix(x.Name.String(), "."))
	base, in := strings.CutSuffix(nm, ".cluster.local")
	back := x.Type == dnsmessage.TypePTR && strings.HasSuffix(nm, ".in-addr.arpa") && strings.HasSuffix(nm, ".10.in-addr.arpa")
	if !in && !back {
		if up != "" && up != dnsIP {
			if c, err := net.DialTimeout("udp4", up+":53", time.Second); err == nil {
				defer c.Close()
				c.SetDeadline(time.Now().Add(3 * time.Second))
				c.Write(q)
				b := make([]byte, 4096)
				if n, err := c.Read(b); err == nil {
					return b[:n]
				}
			}
		}
		h.RCode = dnsmessage.RCodeServerFailure
	}
	var found []string
	var srv []dnsmessage.SRVResource
	alias, ptr := "", ""
	f := strings.Split(base, ".")
	if in && len(f) >= 3 && f[len(f)-1] == "svc" {
		n, s := f[len(f)-2], f[len(f)-3]
		if o := st.get(res("services"), n, s); o != nil {
			ip := str(o, "spec", "clusterIP")
			ported := len(f) == 5 && strings.HasPrefix(f[0], "_") && strings.HasPrefix(f[1], "_") // _port._protocol
			add := func(target string) {
				for _, p := range arr(o, "spec", "ports") {
					if "_"+str(p, "name") == f[0] && "_"+strings.ToLower(str(p, "protocol")) == f[1] {
						if t, err := dnsmessage.NewName(target + "."); err == nil {
							srv = append(srv, dnsmessage.SRVResource{Weight: 100, Port: uint16(numOr(p, 0, "port")), Target: t})
						}
					}
				}
			}
			full := s + "." + n + ".svc.cluster.local"
			if str(o, "spec", "type") == "ExternalName" {
				alias = str(o, "spec", "externalName")
			} else if ip != "None" && ip != "" && len(f) == 3 {
				found = append(found, ip)
			} else if ip != "None" && ported {
				add(full)
			} else {
				for _, pd := range st.list(res("pods"), n) {
					if str(pd, "status", "podIP") == "" || len(obj(o, "spec", "selector")) == 0 || !matchLabels(selectorString(obj(o, "spec", "selector")), obj(pd, "metadata", "labels")) {
						continue
					}
					if !ready(pd) && !boolean(o, "spec", "publishNotReadyAddresses") {
						continue
					}
					if ported {
						add(hostname(pd) + "." + full)
					} else if len(f) == 3 || f[0] == hostname(pd) {
						found = append(found, str(pd, "status", "podIP"))
					}
				}
			}
		}
	} else if in && len(f) == 3 && f[2] == "pod" { // 10-42-0-7.namespace.pod
		if ip := net.ParseIP(strings.ReplaceAll(f[0], "-", ".")); ip != nil {
			found = append(found, ip.String())
		}
	} else if back {
		d := strings.Split(strings.TrimSuffix(nm, ".in-addr.arpa"), ".")
		slices.Reverse(d)
		ip := strings.Join(d, ".")
		for _, o := range st.list(res("services"), "") {
			if str(o, "spec", "clusterIP") == ip {
				ptr = name(o) + "." + ns(o) + ".svc.cluster.local"
			}
		}
		for _, o := range st.list(res("pods"), "") {
			if str(o, "status", "podIP") == ip && !boolean(o, "spec", "hostNetwork") {
				ptr = strings.ReplaceAll(ip, ".", "-") + "." + ns(o) + ".pod.cluster.local"
				if sub := str(o, "spec", "subdomain"); sub != "" {
					ptr = hostname(o) + "." + sub + "." + ns(o) + ".svc.cluster.local"
				}
			}
		}
	}
	if (in || back) && found == nil && srv == nil && alias == "" && ptr == "" {
		h.RCode = dnsmessage.RCodeNameError
	}
	h.Response, h.Authoritative, h.RecursionAvailable = true, in, true
	b := dnsmessage.NewBuilder(nil, h)
	b.EnableCompression()
	b.StartQuestions()
	b.Question(x)
	b.StartAnswers()
	head := dnsmessage.ResourceHeader{Name: x.Name, Class: dnsmessage.ClassINET, TTL: 5}
	if t, err := dnsmessage.NewName(alias + "."); err == nil && alias != "" {
		b.CNAMEResource(head, dnsmessage.CNAMEResource{CNAME: t})
	}
	if t, err := dnsmessage.NewName(ptr + "."); err == nil && ptr != "" {
		b.PTRResource(head, dnsmessage.PTRResource{PTR: t})
	}
	if x.Type == dnsmessage.TypeSRV || x.Type == dnsmessage.TypeALL {
		for _, s := range srv {
			b.SRVResource(head, s)
		}
	}
	if x.Type == dnsmessage.TypeA || x.Type == dnsmessage.TypeALL {
		for _, ip := range found {
			var a dnsmessage.AResource
			copy(a.A[:], net.ParseIP(ip).To4())
			b.AResource(head, a)
		}
	}
	r, _ := b.Finish()
	return r
}
