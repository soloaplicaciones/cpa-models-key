package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
)

const abiVersion = 1
const base = "/v0/management/plugins/cpa-models-key"
const resource = "/v0/resource/plugins/cpa-models-key/settings"

type document struct {
	Groups      map[string][]string `json:"groups"`
	Assignments map[string][]string `json:"assignments"`
	Revision    string              `json:"revision,omitempty"`
}
type snapshot struct {
	doc     document
	visible map[string]map[string]bool
}
type store struct {
	path    string
	mu      sync.Mutex
	current atomic.Pointer[snapshot]
}

var catalogs store

func compile(doc document) (*snapshot, error) {
	if doc.Groups == nil || doc.Assignments == nil {
		return nil, errors.New("Faltan grupos o asignaciones")
	}
	for name, ids := range doc.Groups {
		if name == "" || strings.TrimSpace(name) != name || ids == nil {
			return nil, errors.New("Grupo no válido")
		}
		for _, id := range ids {
			if id == "" || strings.TrimSpace(id) != id {
				return nil, errors.New("Identificador de modelo no válido")
			}
		}
	}
	visible := make(map[string]map[string]bool, len(doc.Assignments))
	for scope, names := range doc.Assignments {
		if _, err := hex.DecodeString(scope); err != nil || len(scope) != 64 || strings.ToLower(scope) != scope || names == nil {
			return nil, errors.New("Identificador de clave o asignación no válido")
		}
		ids := map[string]bool{}
		for _, name := range names {
			models, ok := doc.Groups[name]
			if !ok {
				return nil, fmt.Errorf("Grupo inexistente: %s", name)
			}
			for _, id := range models {
				ids[id] = true
			}
		}
		visible[scope] = ids
	}
	doc.Revision = ""
	data, _ := json.Marshal(doc)
	doc.Revision = fmt.Sprintf("%x", sha256.Sum256(data))
	return &snapshot{doc, visible}, nil
}
func parseDocument(raw []byte) (document, error) {
	var doc document
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&doc) != nil || dec.Decode(new(any)) != io.EOF {
		return doc, errors.New("Documento de catálogo no válido")
	}
	return doc, nil
}
func (s *store) load(path string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(path)
	doc := document{Groups: map[string][]string{}, Assignments: map[string][]string{}}
	if err == nil {
		doc, err = parseDocument(raw)
		if err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	} else if prev := s.current.Load(); prev != nil {
		// CPA may reconfigure plugins while other model providers register.
		if path == s.path && len(prev.doc.Groups) == 0 && len(prev.doc.Assignments) == 0 {
			return nil
		}
		return err
	}
	next, err := compile(doc)
	if err != nil {
		return err
	}
	s.path = path
	s.current.Store(next)
	return nil
}

var conflict = errors.New("El catálogo cambió; vuelve a cargar antes de guardar")

func (s *store) save(doc document) (document, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if doc.Revision != s.current.Load().doc.Revision {
		return document{}, conflict
	}
	next, err := compile(doc)
	if err != nil {
		return document{}, err
	}
	dir := filepath.Dir(s.path)
	if err = os.MkdirAll(dir, 0700); err != nil {
		return document{}, err
	}
	f, err := os.CreateTemp(dir, ".catalog-*")
	if err != nil {
		return document{}, err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(next.doc)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return document{}, err
	}
	if closeErr != nil {
		return document{}, closeErr
	}
	if err = os.Rename(f.Name(), s.path); err != nil {
		return document{}, err
	}
	s.current.Store(next)
	return next.doc, nil
}
func interceptModelList(raw []byte) ([]byte, error) {
	if bytes.HasPrefix(raw, []byte(`{"Kind":"execution",`)) || bytes.HasPrefix(raw, []byte(`{"Kind":"count_tokens",`)) {
		return okEnvelope(responseInterceptResponse{})
	}
	var req responseInterceptRequest
	if err := decodeJSON(raw, &req); err != nil {
		return nil, err
	}
	result := responseInterceptResponse{}
	if req.Kind != "model_list" || req.StatusCode != http.StatusOK {
		return okEnvelope(result)
	}
	result.Headers = http.Header{"Cache-Control": {"private, no-store"}}
	scope, _ := req.Metadata["caller_scope"].(string)
	snap := catalogs.current.Load()
	allowed, assigned := snap.visible[scope]
	if assigned || (scope == "" && len(snap.visible) > 0) {
		result.Body = filterModelList(req.Body, req.SourceFormat, allowed)
		if result.Body != nil {
			result.ClearHeaders = []string{"Content-Length", "ETag"}
		}
	}
	return okEnvelope(result)
}
