# k8s in a tab

Enough of Kubernetes for one small machine, in one 9 MB program: the API server, the
controllers, the kubelet, the container runtime, the network and DNS. It is meant to be small
enough for Linux running in a web page, compiled to WebAssembly by
[unkernel](https://www.npmjs.com/package/unkernel).

[Its web page](https://lbeckman314.github.io/k8s-in-a-tab/) starts a cluster in a browser tab, a download of about 11 MB, with

- a terminal with `kubectl`, and [tmux](https://github.com/tmux/tmux) to split it,
- a live diagram of what is in the cluster, and of which pod is on which of its simulated nodes: stop one, and watch its pods move. Click anything in it for its state, logs, events and YAML, to
  scale or delete it, or to find out why it fails,
- [K9s](https://k9scli.io), about 60 MB more, downloaded and kept once the cluster is up (or when it first opens, if the browser is set to save data), and a web view with the same keys, which needs no download,
- your cluster kept in the browser between reloads, until you ask for a new one: objects, volumes and your files, in tens of kilobytes,
- charts of what the machine and the pods use, and the cluster's events,
- links to a setup, copied by its share button: the tab, the theme, the panel and more. With `run=` added, a link runs an example too, as in [`?tab=events&theme=dark&run=broken.yaml`](https://lbeckman314.github.io/k8s-in-a-tab/?tab=events&theme=dark&run=broken.yaml).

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

To change only the page, its words, style or layout, nothing needs building, and Node.js is enough:

```sh
cd web && npm install && node preview.mjs   # then open http://localhost:8080
```

That uses the machine of the [published page](https://liambeckman.com/k8s-in-a-tab/) with the files in `web/page`:
edit one, and reload. The guide's words are in `web/page/guide.md`.

`node check.mjs` tries it in Chrome, and `node pictures.mjs` draws the icon and the picture for links to the page.

## What it does

- Jobs, Deployments with rollouts and rollbacks, Services (cluster IP and node port), DNS,
  config maps, volume claims, probes, resource limits, `kubectl logs` and `kubectl exec`.
- Access control: a token for the administrator, made anew at each start, and signed ones for
  service accounts and their pods; roles and bindings on every request; `kubectl auth can-i`,
  `kubectl auth whoami` and `--as`.
- Several nodes, simulated: `-workers 2` adds two, and so does creating a Node object. They share the one Linux, but
  have addresses, labels and taints of their own. A scheduler respects node selectors, affinities, tolerations,
  spread constraints and requests; DaemonSets, `kubectl cordon` and `kubectl drain` do what they should.
  `kubectl annotate node worker-1 k8s-in-a-tab/stopped=true` stops one: its pods are frozen and cut off, the cluster
  notices after 4 seconds, and replaces them 10 seconds later (40 seconds and 5 minutes in Kubernetes).
- `kubectl top`, from the containers' control groups (`metrics.k8s.io`).
- Passes most of [Kubernetes' own conformance tests](#kubernetes-conformance-tests).
- Runs [TESK](https://github.com/elixir-cloud-aai/TESK), and [K9s](https://k9scli.io).

## What it doesn't do yet

| | |
| --- | --- |
| Prometheus and Grafana | Not included: they need several hundred MB of memory, more than the page's machine has |
| Client certificates, audit logs, admission policies | No |
| Saved state | In memory. `GET /state` saves the objects and volumes to a file and `POST /state` puts them back, which the page does around a reload; pods start again |
| Images | Read from archives (`docker save`), not from registries |
| Admission webhooks, network policies, quotas | Not applied |
| Files with `kind: List` | Need `--validate=false`; files with several documents don't |
| `kubectl attach`, and `kubectl run -i` | Refused; `kubectl logs` and `kubectl exec -it` work |
| Nodes on other machines | No: all nodes share one Linux, its CPU and its memory |

## Kubernetes' conformance tests

`test/conformance.sh` runs [Kubernetes' own conformance tests](https://www.cncf.io/training/certification/software-conformance/),
those of 1.34, against the cluster in a container on Linux, not in a browser. 261 of the 424 run,
and all of them pass: pods, volumes, networking, workloads, `kubectl` and more.
[`test/conformance-skip.txt`](test/conformance-skip.txt) lists the others, and why each is left out: most need
something that this cluster doesn't have, such as admission webhooks, or two nodes. So this isn't a certified
Kubernetes, and doesn't aim to be one: the tests are there to find what would surprise you.

## Your own images

The page can't download images, as registries such as Docker Hub don't let web pages read from them.
So make a file of an image, and drop it on the page (or choose it under Examples):

```sh
docker pull --platform linux/arm64 nginx:alpine
docker save --platform linux/arm64 nginx:alpine -o nginx.tar
```

Docker before version 28 has no `--platform` for `docker save`: leave it out there. The image has to be
for linux/arm64 and small: all images together have about 125 MB, unpacked. The file goes nowhere but to
the cluster in your browser, which keeps it for after a reload.

Outside of a browser, an administrator can do the same while the cluster runs:
`curl -T nginx.tar -X POST https://127.0.0.1:6443/images`, with the token and certificate of the kubeconfig.

## Alternatives

This is a small stand-in for Kubernetes, to try things in and to show them: one machine, 384 MiB of
memory, nothing that lasts longer than your browser's storage, and no network to the outside. If that
doesn't fit:

| If you need | Look at |
| --- | --- |
| Real Kubernetes, in a browser tab | [Tabernetes](https://github.com/jkroepke/tabernetes), compared below |
| Animated or interactive Kubernetes lessons in a page of your own | [Webernetes](https://github.com/ngrok/webernetes), a partial port of Kubernetes to TypeScript. Its images are written in TypeScript; it doesn't run real ones |
| A real cluster to practise on, with nothing to install | [Killercoda](https://killercoda.com) or [iximiuz Labs](https://labs.iximiuz.com): virtual machines on their servers, free up to a point, with an account |
| A real cluster on your own computer, or in CI | [kind](https://kind.sigs.k8s.io), [k3d](https://k3d.io) or [minikube](https://minikube.sigs.k8s.io) |
| Thousands of nodes, to test a scheduler or a controller | [KWOK](https://kwok.sigs.k8s.io), which simulates them beside a real API server |
| One container in a page, without Kubernetes | [container2wasm](https://github.com/container2wasm/container2wasm), which turns an image into WebAssembly |
| Linux in a page, for x86 programs | [WebVM](https://github.com/leaningtech/webvm), which can also reach the internet through Tailscale |
| Bioinformatics tools in a page | [sandbox.bio](https://sandbox.bio), with tutorials |
| Workflows in a page | [The nf-ga4gh demo](https://nextflow-io.github.io/nf-ga4gh/): Nextflow and a GA4GH TES server, on the same unkernel as this |
| Anything in production | A Kubernetes that has passed the [conformance tests](https://www.cncf.io/training/certification/software-conformance/) |

From their documentation, in December 2026.

### This or Tabernetes?

[Tabernetes](https://github.com/jkroepke/tabernetes) also runs Kubernetes in a browser tab, from the
other end: it compiles the real API server, controllers and scheduler, with a few changes, to WebAssembly, and gives each
pod a Linux of its own. This project is a small reimplementation, inside one Linux that also runs
other programs.

**Use Tabernetes if you want**

- real Kubernetes, with all that it does,
- images from Docker Hub, by name,
- nodes that are machines of their own, network policies, or a package to put a cluster in a page of your own.

**Use k8s in a tab if you want**

- the usual command-line programs, such as `kubectl`, K9s or a workflow engine, beside the cluster in
  the same Linux,
- many small pods (Tabernetes runs up to 8 in a tab): they share one kernel, and are only processes,
- little to download and little memory,
- the same program outside of a browser, for example as a quick cluster for tests in CI.

| | Tabernetes | k8s in a tab |
| --- | --- | --- |
| Control plane | The real one | A reimplementation, about 10 MB with its Linux |
| A pod | A Linux of its own | Processes in one shared Linux |
| Images | From registries, through a mirror that lets web pages read it | From files: drop what `docker save` wrote on the page |
| After a reload | The cluster is still there, its pods start again | The same |
| Nodes | Each tab, and machines with Docker | Simulated, in one Linux |
| Outside of a browser | Not described | One program for Linux |

If you are learning Kubernetes, or need it to behave exactly as Kubernetes does, start with
Tabernetes. (From its documentation, in December 2026.)

## The code

`api.go` and `store.go` are the API server, `auth.go` its access control, `controllers.go` the controllers, `nodes.go` the nodes and the scheduler, `kubelet.go`,
`container.go`, `image.go` and `upload.go` run pods and take in images, `net.go` is the network and DNS, `metrics.go` measures what pods use, and tells the page of every change. `schema.txt` holds the
fields of Kubernetes' protobuf messages, and `tools/schema.py` writes it. In the code, the
program is called "mini". `web/` is the page: `build.mjs` makes its machine, `site.mjs` the site. Much of
the page's layout comes from the browser demo of [nf-ga4gh](https://github.com/nextflow-io/nf-ga4gh) (Apache License 2.0),
and its icons from [Tabler](https://tabler.io/icons) (MIT).

Licensed under the [Apache License 2.0](LICENSE). Not affiliated with the Kubernetes project.
