// k8s-in-a-tab ("mini" in the code): enough of Kubernetes for one small machine, in one process.
// Requests need a token, and Kubernetes' roles say what they may do (auth.go).
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"flag"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const nodeName = "controlplane"

var (
	st      = newStore()
	dataDir string
	caPEM   []byte
)

// The main thread stays with main: /proc/1 shows its network, and the threads that make pods change theirs.
func init() { runtime.LockOSThread() }

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "mini:", err)
		os.Exit(1)
	}
}

func certs() tls.Certificate {
	ck, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "mini-ca"}, NotBefore: time.Now().Add(-24 * time.Hour), NotAfter: time.Now().AddDate(10, 0, 0), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	cd, err := x509.CreateCertificate(rand.Reader, ca, ca, &ck.PublicKey, ck)
	must(err)
	ca, _ = x509.ParseCertificate(cd)
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	t := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "mini"}, NotBefore: ca.NotBefore, NotAfter: ca.NotAfter, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames: []string{"localhost", "kubernetes", "kubernetes.default", "kubernetes.default.svc", "kubernetes.default.svc.cluster.local"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP(apiIP), net.ParseIP(hostIP)}}
	d, err := x509.CreateCertificate(rand.Reader, t, ca, &k.PublicKey, ck)
	must(err)
	caPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cd})
	return tls.Certificate{Certificate: [][]byte{d}, PrivateKey: k}
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == childArg {
		containerInit()
		return
	}
	images := flag.String("images", "", "directory with image archives (docker save)")
	config := flag.String("kubeconfig", "/etc/mini/kubeconfig", "file to write for kubectl")
	listen := flag.String("listen", "127.0.0.1:6443", "address of the API server")
	flag.StringVar(&dataDir, "data", "/var/lib/mini", "directory for images, volumes and pods")
	flag.Parse()
	t0 := time.Now()
	for _, d := range []string{"layers", "pods", "volumes"} {
		must(os.MkdirAll(dataDir+"/"+d, 0o755))
	}
	if _, err := os.Stat("/sys/fs/cgroup/cgroup.type"); err == nil {
		// In a container this is not the real root, and a group with processes of its own
		// can't share out memory among its children.
		os.Mkdir("/sys/fs/cgroup/init", 0o755)
		b, _ := os.ReadFile("/sys/fs/cgroup/cgroup.procs")
		for _, p := range strings.Fields(string(b)) {
			os.WriteFile("/sys/fs/cgroup/init/cgroup.procs", []byte(p), 0)
		}
	}
	must(os.Chmod(dataDir, 0o700)) // it has the tokens and secrets of the pods
	os.MkdirAll(cgroot, 0o755)
	for _, d := range []string{"/sys/fs/cgroup", cgroot} {
		for _, c := range []string{"+memory", "+cpu", "+pids"} {
			os.WriteFile(d+"/cgroup.subtree_control", []byte(c), 0)
		}
	}
	cert := certs()
	must(setupBridge())
	findImages(*images)
	for _, n := range []string{"default", "kube-system", "kube-public"} {
		create(res("namespaces"), M{"metadata": M{"name": n, "labels": M{"kubernetes.io/metadata.name": n}}}, false)
	}
	defaultRoles()
	var u unix.Utsname
	unix.Uname(&u)
	var si unix.Sysinfo_t
	unix.Sysinfo(&si)
	c := M{"cpu": fmt.Sprint(runtime.NumCPU()), "memory": fmt.Sprintf("%dKi", uint64(si.Totalram)*uint64(si.Unit)/1024), "pods": "250"}
	create(res("nodes"), M{"metadata": M{"name": nodeName, "labels": M{"kubernetes.io/hostname": nodeName, "kubernetes.io/os": "linux", "kubernetes.io/arch": runtime.GOARCH, "node-role.kubernetes.io/control-plane": "true"}},
		"spec": M{"podCIDR": "10.42.0.0/24"}, "status": M{"capacity": c, "allocatable": c, "addresses": A{M{"type": "InternalIP", "address": hostIP}, M{"type": "Hostname", "address": nodeName}},
			"conditions": A{M{"type": "Ready", "status": "True", "reason": "KubeletReady", "message": "mini is ready", "lastHeartbeatTime": stamp(), "lastTransitionTime": stamp()}},
			"nodeInfo":   M{"architecture": runtime.GOARCH, "operatingSystem": "linux", "kernelVersion": strings.TrimRight(string(u.Release[:]), "\x00"), "osImage": "Linux", "containerRuntimeVersion": "mini://0", "kubeletVersion": "v1.34.0+mini"}}}, false)
	create(res("storageclasses"), M{"metadata": M{"name": "local", "annotations": M{"storageclass.kubernetes.io/is-default-class": "true"}}, "provisioner": "mini/local", "reclaimPolicy": "Delete", "volumeBindingMode": "Immediate"}, false)
	create(res("services"), M{"metadata": M{"name": "kubernetes", "namespace": "default"}, "spec": M{"clusterIP": apiIP, "ports": A{M{"name": "https", "port": 443, "targetPort": 6443}}}}, false)
	create(res("services"), M{"metadata": M{"name": "kube-dns", "namespace": "kube-system"}, "spec": M{"clusterIP": dnsIP, "ports": A{M{"name": "dns", "port": 53, "protocol": "UDP"}}}}, false)
	go serveDNS()
	go sampler()
	srv := &http.Server{Handler: http.HandlerFunc(handle), TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}, NextProtos: []string{"h2", "http/1.1"}}}
	for _, a := range []string{*listen, apiIP + ":443"} {
		l, err := net.Listen("tcp4", a)
		must(err)
		go func() { must(srv.ServeTLS(l, "", "")) }()
	}
	_, port, _ := net.SplitHostPort(*listen)
	os.MkdirAll((*config)[:strings.LastIndex(*config, "/")+1], 0o755)
	must(os.WriteFile(*config, []byte(fmt.Sprintf("apiVersion: v1\nkind: Config\nclusters: [{name: mini, cluster: {server: 'https://127.0.0.1:%s', certificate-authority-data: %s}}]\nusers: [{name: admin, user: {token: %s}}]\ncontexts: [{name: mini, context: {cluster: mini, user: admin}}]\ncurrent-context: mini\n", port, b64(string(caPEM)), adminToken)), 0o600))
	must(os.Chmod(*config, 0o600)) // also if it was there
	fmt.Printf("ready after %d ms\n", time.Since(t0).Milliseconds())
	controllers()
}
