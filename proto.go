package main

import (
	"bytes"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"math"
	"strings"
	"time"
)

// Clients may send their objects as protobuf. schema.txt has the messages of Kubernetes' API.
//
//go:embed schema.txt
var schemaText string

type pfield struct {
	name, typ string
	kind      byte // o: optional, r: repeated, m: map
}

// schema reads one message; it is needed too rarely to keep all of them.
func schema(msg string) map[int]pfield {
	i := strings.Index(schemaText, "\n"+msg+" ")
	if i < 0 {
		return nil
	}
	l, _, _ := strings.Cut(schemaText[i+1:], "\n")
	out := map[int]pfield{}
	for _, f := range strings.Fields(l)[1:] {
		n := 0
		for f[0] >= '0' && f[0] <= '9' {
			n = n*10 + int(f[0]-'0')
			f = f[1:]
		}
		nm, ty, _ := strings.Cut(f[1:], ":")
		out[n] = pfield{nm, ty, f[0]}
	}
	return out
}
func wire(b []byte, f func(n int, v uint64, s []byte)) bool {
	for len(b) > 0 {
		t, l := binary.Uvarint(b)
		if l <= 0 {
			return false
		}
		b = b[l:]
		switch t & 7 {
		case 0:
			v, l := binary.Uvarint(b)
			if l <= 0 {
				return false
			}
			f(int(t>>3), v, nil)
			b = b[l:]
		case 1:
			if len(b) < 8 {
				return false
			}
			f(int(t>>3), binary.LittleEndian.Uint64(b), nil)
			b = b[8:]
		case 2:
			n, l := binary.Uvarint(b)
			if l <= 0 || n > uint64(len(b)-l) {
				return false
			}
			f(int(t>>3), 0, b[l:l+int(n)])
			b = b[l+int(n):]
		default:
			return false
		}
	}
	return true
}

var inline = map[string]bool{"@core.v1.VolumeSource": true, "@core.v1.EphemeralContainerCommon": true, "@core.v1.ProbeHandler": true, "@core.v1.PersistentVolumeSource": true, "@core.v1.LocalObjectReference": true}

func decode(msg string, b []byte) (any, bool) {
	good := true
	switch msg {
	case "#apis.meta.v1.Time", "#apis.meta.v1.MicroTime":
		var s, n int64
		wire(b, func(f int, v uint64, _ []byte) {
			if f == 1 {
				s = int64(v)
			} else {
				n = int64(v)
			}
		})
		if len(b) == 0 {
			return nil, true
		}
		if msg == "#apis.meta.v1.MicroTime" {
			return time.Unix(s, n).UTC().Format("2006-01-02T15:04:05.000000Z07:00"), true
		}
		return time.Unix(s, n).UTC().Format(time.RFC3339), true
	case "#api.resource.Quantity":
		q := "0"
		wire(b, func(_ int, _ uint64, s []byte) { q = string(s) })
		return q, true
	case "#util.intstr.IntOrString":
		var t, i uint64
		var s string
		wire(b, func(f int, v uint64, x []byte) {
			switch f {
			case 1:
				t = v
			case 2:
				i = v
			case 3:
				s = string(x)
			}
		})
		if t == 1 {
			return s, true
		}
		return float64(int32(i)), true
	case "#runtime.RawExtension", "#apis.meta.v1.FieldsV1":
		var v any
		wire(b, func(_ int, _ uint64, s []byte) { json.Unmarshal(s, &v) })
		return v, true
	}
	sc := schema(msg)
	if sc == nil {
		return nil, false
	}
	o := M{}
	one := func(t string, v uint64, s []byte) any {
		switch t {
		case "string":
			return string(s)
		case "bytes":
			return base64.StdEncoding.EncodeToString(s)
		case "bool":
			return v != 0
		case "int32":
			return float64(int32(v))
		case "int64", "uint32", "uint64":
			return float64(int64(v))
		case "double":
			return math.Float64frombits(v)
		}
		x, ok := decode(t, s)
		good = good && ok
		return x
	}
	empty := func(x any) bool {
		m, isM := x.(M)
		return x == nil || x == "" || isM && len(m) == 0
	}
	good = wire(b, func(n int, v uint64, s []byte) {
		f, ok := sc[n]
		if !ok {
			return
		}
		switch f.kind {
		case 'r':
			o[f.name] = append(arr(o, f.name), one(f.typ, v, s))
		case 'm':
			var k string
			var x any = ""
			if f.typ != "string" && f.typ != "bytes" {
				x = nil
			}
			wire(s, func(n int, v uint64, s []byte) {
				if n == 1 {
					k = string(s)
				} else {
					x = one(f.typ, v, s)
				}
			})
			def(o, M{}, f.name)
			o[f.name].(M)[k] = x
		default:
			x := one(f.typ, v, s)
			if inline[f.typ] && (f.name == "volumeSource" || f.name == "ephemeralContainerCommon" || f.name == "handler" || f.name == "persistentVolumeSource" || f.name == "localObjectReference") {
				m, _ := x.(M)
				for k, y := range m {
					o[k] = y
				}
				return
			}
			// Go writes the zero value of what is not a pointer. An empty string means "not set"; an empty
			// object can matter (emptyDir), except for the ones that are always there.
			if x == nil || x == "" || empty(x) && strings.Contains(" metadata status strategy resources updateStrategy ", " "+f.name+" ") {
				return
			}
			o[f.name] = x
		}
	}) && good
	return o, good
}

var protoMagic = []byte("k8s\x00")

func fromProto(b []byte) (any, bool) {
	b, ok := bytes.CutPrefix(b, protoMagic)
	if !ok {
		return nil, false
	}
	var tm, raw []byte
	wire(b, func(n int, _ uint64, s []byte) {
		if n == 1 {
			tm = s
		} else if n == 2 {
			raw = s
		}
	})
	var av, kind string
	wire(tm, func(n int, _ uint64, s []byte) {
		if n == 1 {
			av = string(s)
		} else if n == 2 {
			kind = string(s)
		}
	})
	g, v, ok := strings.Cut(av, "/")
	if !ok {
		g, v = "core", av
	}
	g, _, _ = strings.Cut(g, ".")
	msg := "@" + g + "." + v + "." + kind
	if g == "apiextensions" {
		msg = "k8s.io.apiextensions_apiserver.pkg.apis.apiextensions." + v + "." + kind
	}
	if kind == "DeleteOptions" || kind == "Table" || g == "meta" {
		msg = "#apis.meta.v1." + kind
	}
	o, ok := decode(msg, raw)
	if m, is := o.(M); is && ok {
		m["apiVersion"], m["kind"] = av, kind
	}
	return o, ok
}
