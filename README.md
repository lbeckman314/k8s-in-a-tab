# k8s-in-a-tab

Enough of Kubernetes for one small machine, in one 9 MB program: the API server, the
controllers, the kubelet, the container runtime, the network and DNS. It is meant to be small
enough for Linux running in a web page, compiled to WebAssembly by
[unkernel](https://www.npmjs.com/package/unkernel).

**This is an early prototype.** It has run in unkernel under Node.js, but not yet in a real
browser or on a phone.

> [!WARNING]
> There is no access control. Everyone who can reach the API, including every pod, is the
> administrator. It listens on `127.0.0.1` unless told otherwise. Don't give it a public address.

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

## What it does

- Jobs, Deployments with rollouts and rollbacks, Services (cluster IP and node port), DNS,
  config maps, volume claims, probes, resource limits, `kubectl logs` and `kubectl exec`.
- Runs [TESK](https://github.com/elixir-cloud-aai/TESK), and [K9s](https://k9scli.io).

## What it doesn't do yet

| | |
| --- | --- |
| Access control | Roles and bindings are stored, and ignored |
| Saved state | Objects are kept in memory, and gone after a restart |
| Images | Read from archives (`docker save`), not from registries |
| Admission webhooks, network policies, quotas | Not applied |
| `kubectl attach`, and `kubectl run -i` | Refused; `kubectl logs` and `kubectl exec -it` work |
| More than one node | No |

It has not been through Kubernetes' conformance tests.

## Related

[Tabernetes](https://github.com/jkroepke/tabernetes) runs the real Kubernetes control plane in a
browser tab, with tabs as nodes. This project goes the other way: a much smaller
reimplementation, inside a Linux machine that has other work to do.

## The code

`api.go` and `store.go` are the API server, `controllers.go` the controllers, `kubelet.go`,
`container.go` and `image.go` run pods, `net.go` is the network and DNS. `schema.txt` holds the
fields of Kubernetes' protobuf messages, and `tools/schema.py` writes it. In the code, the
program is called "mini".

Licensed under the [Apache License 2.0](LICENSE). Not affiliated with the Kubernetes project.
