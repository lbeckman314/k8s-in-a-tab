package main

import (
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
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
			if str(p, "protocol") != "TCP" {
				continue
			}
			k := key(ns(s), name(s))
			want[fmt.Sprintf("%s:%d", ip, numOr(p, 0, "port"))] = &proxy{svc: k, n: i}
			if np, ok := num(p, "nodePort"); ok {
				want[fmt.Sprintf("0.0.0.0:%d", np)] = &proxy{svc: k, n: i}
			}
		}
	}
	for a, p := range proxies {
		if w := want[a]; w == nil || w.svc != p.svc || w.n != p.n {
			p.l.Close()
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
		l, err := net.Listen("tcp4", a)
		if err != nil {
			continue
		}
		p.l = l
		proxies[a] = p
		go p.run()
	}
}

var turn uint32

func (p *proxy) run() {
	for {
		c, err := p.l.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			n, nm, _ := strings.Cut(p.svc, "/")
			e := st.get(res("endpoints"), n, nm)
			sub, _ := first(arr(e, "subsets")).(M)
			ads := arr(sub, "addresses")
			pt := arr(sub, "ports")
			if len(ads) == 0 || len(pt) <= p.n {
				if t, ok := c.(*net.TCPConn); ok {
					t.SetLinger(0)
				}
				return
			}
			turn++
			b, err := net.DialTimeout("tcp4", fmt.Sprintf("%s:%d", str(ads[int(turn)%len(ads)], "ip"), numOr(pt[p.n], 0, "port")), 5*time.Second)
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
	if !in {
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
	f := strings.Split(base, ".")
	if in && len(f) >= 3 && f[len(f)-1] == "svc" {
		n, s := f[len(f)-2], f[len(f)-3]
		if o := st.get(res("services"), n, s); o != nil {
			if ip := str(o, "spec", "clusterIP"); ip != "None" && ip != "" && len(f) == 3 {
				found = append(found, ip)
			} else {
				for _, pd := range st.list(res("pods"), n) {
					if str(pd, "status", "podIP") != "" && matchLabels(selectorString(obj(o, "spec", "selector")), obj(pd, "metadata", "labels")) && (len(f) == 3 || f[0] == name(pd)) {
						found = append(found, str(pd, "status", "podIP"))
					}
				}
			}
		}
	}
	if in && found == nil {
		h.RCode = dnsmessage.RCodeNameError
	}
	h.Response, h.Authoritative, h.RecursionAvailable = true, in, true
	b := dnsmessage.NewBuilder(nil, h)
	b.StartQuestions()
	b.Question(x)
	b.StartAnswers()
	if x.Type == dnsmessage.TypeA || x.Type == dnsmessage.TypeALL {
		for _, ip := range found {
			var a dnsmessage.AResource
			copy(a.A[:], net.ParseIP(ip).To4())
			b.AResource(dnsmessage.ResourceHeader{Name: x.Name, Class: dnsmessage.ClassINET, TTL: 5}, a)
		}
	}
	r, _ := b.Finish()
	return r
}
