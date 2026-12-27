package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type M = map[string]any
type A = []any

// Objects in the store are never changed in place: copy, change, put.
func clone(v any) any {
	switch t := v.(type) {
	case M:
		o := make(M, len(t))
		for k, x := range t {
			o[k] = clone(x)
		}
		return o
	case A:
		o := make(A, len(t))
		for i, x := range t {
			o[i] = clone(x)
		}
		return o
	}
	return v
}
func cp(o M) M { return clone(o).(M) }

func get(o any, path ...string) any {
	for _, p := range path {
		m, ok := o.(M)
		if !ok {
			return nil
		}
		o = m[p]
	}
	return o
}
func str(o any, path ...string) string { s, _ := get(o, path...).(string); return s }
func obj(o any, path ...string) M      { m, _ := get(o, path...).(M); return m }
func arr(o any, path ...string) A      { a, _ := get(o, path...).(A); return a }
func num(o any, path ...string) (int, bool) {
	switch v := get(o, path...).(type) {
	case float64:
		return int(v), true
	case int:
		return v, true
	case int64:
		return int(v), true
	}
	return 0, false
}
func numOr(o any, d int, path ...string) int {
	if n, ok := num(o, path...); ok {
		return n
	}
	return d
}
func boolean(o any, path ...string) bool { b, _ := get(o, path...).(bool); return b }
func set(o M, v any, path ...string) {
	for _, p := range path[:len(path)-1] {
		n, ok := o[p].(M)
		if !ok {
			n = M{}
			o[p] = n
		}
		o = n
	}
	o[path[len(path)-1]] = v
}
func def(o M, v any, path ...string) {
	if get(o, path...) == nil {
		set(o, v, path...)
	}
}
func name(o M) string { return str(o, "metadata", "name") }
func ns(o M) string   { return str(o, "metadata", "namespace") }
func uid(o M) string  { return str(o, "metadata", "uid") }
func stamp() string   { return time.Now().UTC().Format(time.RFC3339) }
func rnd(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)[:n]
}
func newUID() string {
	h := rnd(32)
	return h[:8] + "-" + h[8:12] + "-4" + h[13:16] + "-a" + h[17:20] + "-" + h[20:]
}

type event struct {
	typ      string
	res      *Res
	obj, old M
	rv       int
}
type store struct {
	sync.RWMutex
	rv      int
	objs    map[string]map[string]M // resource key -> ns/name -> object
	log     []event                 // the last events, for watches that start in the past
	subs    map[chan event]bool
	changed chan struct{}
}

func newStore() *store {
	return &store{rv: 1, objs: map[string]map[string]M{}, subs: map[chan event]bool{}, changed: make(chan struct{}, 1)}
}

type apiErr struct {
	code        int
	reason, msg string
}

func (e *apiErr) Error() string { return e.msg }
func notFound(r *Res, n string) error {
	return &apiErr{404, "NotFound", fmt.Sprintf("%s %q not found", r.full(), n)}
}
func conflict(r *Res, n string) error {
	return &apiErr{409, "Conflict", fmt.Sprintf("Operation cannot be fulfilled on %s %q: the object has been modified; please apply your changes to the latest version and try again", r.full(), n)}
}
func key(n, nm string) string { return n + "/" + nm }

func (s *store) emit(e event) {
	s.log = append(s.log, e)
	if len(s.log) > 600 {
		s.log = append([]event(nil), s.log[300:]...)
	}
	for c := range s.subs {
		select {
		case c <- e:
		default: // a client that doesn't read: it starts again
			delete(s.subs, c)
			close(c)
		}
	}
	s.kick()
}
func (s *store) kick() {
	select {
	case s.changed <- struct{}{}:
	default:
	}
}
func (s *store) get(r *Res, n, nm string) M {
	s.RLock()
	defer s.RUnlock()
	return s.objs[r.key()][key(n, nm)]
}
func (s *store) list(r *Res, n string) []M {
	s.RLock()
	defer s.RUnlock()
	return s.listLocked(r, n)
}
func (s *store) listLocked(r *Res, n string) []M {
	var ks []string
	for k := range s.objs[r.key()] {
		if n == "" || strings.HasPrefix(k, n+"/") {
			ks = append(ks, k)
		}
	}
	sort.Strings(ks)
	out := make([]M, len(ks))
	for i, k := range ks {
		out[i] = s.objs[r.key()][k]
	}
	return out
}
func (s *store) create(r *Res, o M) (M, error) {
	s.Lock()
	defer s.Unlock()
	k := key(ns(o), name(o))
	if s.objs[r.key()][k] != nil {
		return nil, &apiErr{409, "AlreadyExists", fmt.Sprintf("%s %q already exists", r.full(), name(o))}
	}
	if !r.is("jobs") {
		set(o, newUID(), "metadata", "uid")
	}
	set(o, stamp(), "metadata", "creationTimestamp")
	if get(o, "spec") != nil {
		set(o, 1, "metadata", "generation")
	}
	s.rv++
	set(o, strconv.Itoa(s.rv), "metadata", "resourceVersion")
	if s.objs[r.key()] == nil {
		s.objs[r.key()] = map[string]M{}
	}
	s.objs[r.key()][k] = o
	s.emit(event{"ADDED", r, o, nil, s.rv})
	return o, nil
}

// update changes the live object with f; nothing is written if f changes nothing.
func (s *store) update(r *Res, n, nm string, f func(M) (M, error)) (M, error) {
	s.Lock()
	defer s.Unlock()
	k := key(n, nm)
	old := s.objs[r.key()][k]
	if old == nil {
		return nil, notFound(r, nm)
	}
	o, err := f(cp(old))
	if err != nil {
		return nil, err
	}
	for _, f := range []string{"uid", "creationTimestamp", "name", "namespace", "resourceVersion", "generation", "deletionTimestamp"} {
		if v := get(old, "metadata", f); v != nil {
			set(o, v, "metadata", f)
		}
	}
	a, _ := json.Marshal(old)
	b, _ := json.Marshal(o)
	if string(a) == string(b) {
		return old, nil
	}
	sa, _ := json.Marshal(old["spec"])
	sb, _ := json.Marshal(o["spec"])
	if string(sa) != string(sb) {
		set(o, numOr(old, 0, "metadata", "generation")+1, "metadata", "generation")
	}
	s.rv++
	set(o, strconv.Itoa(s.rv), "metadata", "resourceVersion")
	if str(o, "metadata", "deletionTimestamp") != "" && len(arr(o, "metadata", "finalizers")) == 0 && !r.is("pods") {
		delete(s.objs[r.key()], k)
		s.emit(event{"DELETED", r, o, old, s.rv})
		return o, nil
	}
	s.objs[r.key()][k] = o
	s.emit(event{"MODIFIED", r, o, old, s.rv})
	return o, nil
}

// delete marks what has finalizers, and pods that run, and removes the rest.
func (s *store) delete(r *Res, n, nm string, grace int) (M, error) {
	s.Lock()
	defer s.Unlock()
	k := key(n, nm)
	old := s.objs[r.key()][k]
	if old == nil {
		return nil, notFound(r, nm)
	}
	o := cp(old)
	s.rv++
	set(o, strconv.Itoa(s.rv), "metadata", "resourceVersion")
	if len(arr(o, "metadata", "finalizers")) > 0 || r.is("pods") && grace > 0 {
		if str(o, "metadata", "deletionTimestamp") == "" {
			set(o, stamp(), "metadata", "deletionTimestamp")
			set(o, grace, "metadata", "deletionGracePeriodSeconds")
			s.objs[r.key()][k] = o
			s.emit(event{"MODIFIED", r, o, old, s.rv})
		}
		return o, nil
	}
	delete(s.objs[r.key()], k)
	s.emit(event{"DELETED", r, o, old, s.rv})
	return o, nil
}
