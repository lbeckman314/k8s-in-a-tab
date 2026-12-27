# k8s-in-a-tab

Enough of Kubernetes for one small machine, in one 9 MB program: the API server, the
controllers, the kubelet, the container runtime, the network and DNS. It is meant to be small
enough for Linux running in a web page, compiled to WebAssembly by
[unkernel](https://www.npmjs.com/package/unkernel).

Its web page starts a cluster in a browser tab, with `kubectl` and [K9s](https://k9scli.io) in a
terminal: a download of about 10 MB, and about 60 MB more when K9s opens.

> [!WARNING]
> This is an early prototype. It checks who asks and what they may do, but nobody has audited that,
> and pods run as root with little to hold them. Don't give it a public address, or run images you
> don't trust.

## Try it

It needs Linux, root and cgroups v2, so a privileged container is the easiest place:

```sh
KUBECTL=$(which kubectl) test/docker.sh   # needs Go, Docker, and a static kubectl on Linux
```

In WebAssembly, with Node.js 24, `mkfs.ext4`, and kubectl and an image for `linux/arm64`:

```sh
CGO_ENABLED=0 GOARCH=arm64 go build -ldflags='-s -w' -o bin/linux-arm64/k8s-in-a-tab .
(cd unkernel && npm install)
node unkernel/run.mjs path/to/kubectl path/to/images
```

There, it is ready within about a second, and uses about 14 MiB after a first job.

### The web page

With Node.js 24 and Docker:

```sh
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -ldflags='-s -w' -o bin/linux-arm64/k8s-in-a-tab .
mkdir -p web/images
docker pull --platform linux/arm64 busybox:1.38.0
docker save --platform linux/arm64 -o web/images/busybox.tar busybox:1.38.0
cd web && npm install
node build.mjs && node site.mjs && node serve.mjs   # then open http://localhost:8080
```

`node check.mjs` tries it in Chrome. The page has a menu of styles, each of them a file in
`web/page/styles`; `?style=material` opens one.

## What it does

- Jobs, Deployments with rollouts and rollbacks, Services (cluster IP and node port), DNS,
  config maps, volume claims, probes, resource limits, `kubectl logs` and `kubectl exec`.
- Access control: a token for the administrator, made anew at each start, and signed ones for
  service accounts and their pods; roles and bindings on every request; `kubectl auth can-i`,
  `kubectl auth whoami` and `--as`.
- Runs [TESK](https://github.com/elixir-cloud-aai/TESK), and [K9s](https://k9scli.io).

## What it doesn't do yet

| | |
| --- | --- |
| Client certificates, audit logs, admission policies | No |
| Saved state | Objects are kept in memory, and gone after a restart |
| Images | Read from archives (`docker save`), not from registries |
| Admission webhooks, network policies, quotas | Not applied |
| `kubectl attach`, and `kubectl run -i` | Refused; `kubectl logs` and `kubectl exec -it` work |
| More than one node | No |

It has not been through Kubernetes' conformance tests.

## This or Tabernetes?

[Tabernetes](https://github.com/jkroepke/tabernetes) also runs Kubernetes in a browser tab, from the
other end: it compiles the real API server, controllers and scheduler, with a few changes, to WebAssembly, and gives each
pod a Linux of its own. This project is a small reimplementation, inside one Linux that also runs
other programs.

**Use Tabernetes if you want**

- real Kubernetes, with all that it does,
- images straight from Docker Hub,
- objects and volumes that are still there after a reload,
- several nodes, network policies, or a package to put a cluster in a page of your own.

**Use k8s-in-a-tab if you want**

- the usual command-line programs, such as `kubectl`, K9s or a workflow engine, beside the cluster in
  the same Linux,
- many small pods (Tabernetes runs up to 8 in a tab): they share one kernel, and are only processes,
- little to download and little memory,
- the same program outside of a browser, for example as a quick cluster for tests in CI.

| | Tabernetes | k8s-in-a-tab |
| --- | --- | --- |
| Control plane | The real one | A reimplementation, about 10 MB with its Linux |
| A pod | A Linux of its own | Processes in one shared Linux |
| Images | From registries | From archives, built into the page |
| After a reload | The cluster is still there, its pods start again | A new cluster |
| Nodes | Each tab, and machines with Docker | One |
| Outside of a browser | Not described | One program for Linux |

If you are learning Kubernetes, or need it to behave exactly as Kubernetes does, start with
Tabernetes. (From its documentation, in December 2026.)

## The code

`api.go` and `store.go` are the API server, `auth.go` its access control, `controllers.go` the controllers, `kubelet.go`,
`container.go` and `image.go` run pods, `net.go` is the network and DNS. `schema.txt` holds the
fields of Kubernetes' protobuf messages, and `tools/schema.py` writes it. In the code, the
program is called "mini". `web/` is the page: `build.mjs` makes its machine, `site.mjs` the site.

Licensed under the [Apache License 2.0](LICENSE). Not affiliated with the Kubernetes project.
