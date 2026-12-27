package main

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

func mergePatch(o, p any) any {
	pm, ok := p.(M)
	if !ok {
		return clone(p)
	}
	om, ok := o.(M)
	if !ok {
		om = M{}
	}
	for k, v := range pm {
		if v == nil {
			delete(om, k)
		} else {
			om[k] = mergePatch(om[k], v)
		}
	}
	return om
}

// The lists that a strategic merge patch merges by a key, by field name.
var mergeKeys = map[string][]string{
	"containers": {"name"}, "initContainers": {"name"}, "ephemeralContainers": {"name"}, "env": {"name"}, "volumes": {"name"},
	"volumeMounts": {"mountPath"}, "volumeDevices": {"devicePath"}, "ports": {"containerPort", "port"}, "conditions": {"type"}, "imagePullSecrets": {"name"},
	"hostAliases": {"ip"}, "ownerReferences": {"uid"}, "secrets": {"name"}, "addresses": {"type"}, "taints": {"key"}, "topologySpreadConstraints": {"topologyKey"},
}

func mergeKey(field string, items A) string {
	for _, k := range mergeKeys[field] {
		for _, i := range items {
			if get(i, k) != nil {
				return k
			}
		}
	}
	return ""
}

func strategic(o, p any, field string) any {
	switch pt := p.(type) {
	case M:
		if pt["$patch"] == "replace" {
			c := cp(pt)
			delete(c, "$patch")
			return c
		}
		om, ok := o.(M)
		if !ok {
			om = M{}
		}
		if keep, ok := pt["$retainKeys"].(A); ok {
			ks := map[string]bool{}
			for _, k := range keep {
				ks[fmt.Sprint(k)] = true
			}
			for k := range om {
				if !ks[k] {
					delete(om, k)
				}
			}
		}
		for k, v := range pt {
			if f, ok := strings.CutPrefix(k, "$deleteFromPrimitiveList/"); ok {
				var left A
				for _, x := range arr(om, f) {
					gone := false
					for _, d := range v.(A) {
						gone = gone || d == x
					}
					if !gone {
						left = append(left, x)
					}
				}
				om[f] = left
			} else if strings.HasPrefix(k, "$") {
				continue
			} else if v == nil {
				delete(om, k)
			} else {
				om[k] = strategic(om[k], v, k)
			}
		}
		return om
	case A:
		ol, _ := o.(A)
		if field == "finalizers" {
			out := append(A{}, ol...)
			for _, x := range pt {
				has := false
				for _, y := range out {
					has = has || x == y
				}
				if !has {
					out = append(out, x)
				}
			}
			return out
		}
		mk := mergeKey(field, pt)
		if mk == "" {
			return clone(pt)
		}
		out := append(A{}, ol...)
		var added A // they go first, as in Kubernetes
		for _, x := range pt {
			if get(x, "$patch") == "replace" {
				var all A
				for _, y := range pt {
					if get(y, "$patch") == nil {
						all = append(all, clone(y))
					}
				}
				return all
			}
			at := -1
			for i, y := range out {
				if fmt.Sprint(get(x, mk)) == fmt.Sprint(get(y, mk)) {
					at = i
				}
			}
			switch {
			case get(x, "$patch") == "delete":
				if at >= 0 {
					out = append(out[:at:at], out[at+1:]...)
				}
			case at >= 0:
				out[at] = strategic(clone(out[at]), x, "")
			default:
				added = append(added, strategic(M{}, x, ""))
			}
		}
		return append(added, out...)
	}
	return p
}

func jsonPatch(o any, ops A) (any, error) {
	for _, op := range ops {
		path := strings.Split(str(op, "path"), "/")[1:]
		for i := range path {
			path[i] = strings.NewReplacer("~1", "/", "~0", "~").Replace(path[i])
		}
		v := clone(get(op, "value"))
		kind := str(op, "op")
		if kind == "move" || kind == "copy" {
			return nil, &apiErr{422, "Invalid", "json patch " + kind + " isn't supported"}
		}
		var walk func(o any, path []string) (any, error)
		walk = func(o any, path []string) (any, error) {
			if len(path) == 0 {
				if a, _ := json.Marshal(o); kind == "test" {
					if b, _ := json.Marshal(v); string(a) != string(b) {
						return nil, &apiErr{422, "Invalid", "the test in the json patch failed"}
					}
					return o, nil
				}
				return v, nil
			}
			switch t := o.(type) {
			case M:
				_, has := t[path[0]]
				if len(path) == 1 && kind == "remove" {
					if !has {
						return nil, &apiErr{422, "Invalid", "the path to remove does not exist"}
					}
					delete(t, path[0])
					return t, nil
				}
				n, err := walk(t[path[0]], path[1:])
				if err == nil {
					t[path[0]] = n
				}
				return t, err
			case A:
				if path[0] == "-" {
					return append(t, v), nil
				}
				i, err := strconv.Atoi(path[0])
				if err != nil || i < 0 || i > len(t) || i == len(t) && kind != "add" {
					return nil, &apiErr{422, "Invalid", "no such index in the json patch"}
				}
				if len(path) == 1 && kind == "remove" {
					return append(t[:i:i], t[i+1:]...), nil
				}
				if len(path) == 1 && kind == "add" {
					return append(t[:i:i], append(A{v}, t[i:]...)...), nil
				}
				n, err := walk(t[i], path[1:])
				if err == nil {
					t[i] = n
				}
				return t, err
			}
			return nil, &apiErr{422, "Invalid", "the path in the json patch does not exist"}
		}
		var err error
		if o, err = walk(o, path); err != nil {
			return nil, err
		}
	}
	return o, nil
}
