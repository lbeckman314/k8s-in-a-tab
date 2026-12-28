<!-- The words of the guide that opens with the page. ../guide.mjs says how the links work; `node preview.mjs` shows it. -->

## Start here

- [Start web servers](<run:kubectl apply -f web.yaml> "player-play") Three pods behind one address. Watch them in the diagram.
- [Break something](<run:kubectl apply -f broken.yaml> "bug") Two pods that fail. Click one to find out why.
- [Use several nodes](<run:kubectl apply -f nodes.yaml> "server-2") One pod on each, and one that waits. Stop a node under Diagram, Nodes.

Then look at the [Diagram](#tab/diagram), [K9s](#tab/k9s), [Metrics](#tab/metrics) and [Events](#tab/events) tabs,
or try [more examples](#button/more-examples).

Arranged it the way you like? [Copy a link to it](#button/share-this), to share or to keep.

> [!IMPORTANT]
> **There is no network outside of this tab,** so images can't be downloaded. The cluster has one: `busybox:1.38.0`.
>
> **Your cluster is kept in this browser,** its secrets too, and comes back after a reload, when its pods start again.
> The terminal starts afresh. [Start a new cluster](#button/new-cluster), here or with the button at the top.
