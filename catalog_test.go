package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPublishedRoutes(t *testing.T) {
	catalog := hostCatalog{Models: []publishedModel{
		{ID: "auto", Providers: []string{"model-router"}},
		{ID: "combo/gpt", OwnedBy: "model-router"},
		{ID: "combo/gpt", Providers: []string{"model-router"}},
		{ID: "gpt", OwnedBy: "combos"},
	}}
	got := catalog.selection()
	if strings.Join(got.Models, ",") != "auto,combo/gpt,gpt" || strings.Join(got.Routes, ",") != "auto,combo/gpt" {
		t.Fatalf("Unexpected catalog: %+v", got)
	}
	body := []byte(`{"data":[{"id":"gpt"},{"id":"combo/gpt","owned_by":"model-router"}]}`)
	filtered := filterModelList(body, "openai", map[string]bool{"combo/gpt": true})
	if string(filtered) != `{"data":[{"id":"combo/gpt","owned_by":"model-router"}]}` {
		t.Fatalf("Unexpected route selection: %s", filtered)
	}
}

func TestReloadBeforeFirstSave(t *testing.T) {
	var s store
	path := filepath.Join(t.TempDir(), "catalog.json")
	for range 2 {
		if err := s.load(path); err != nil {
			t.Fatal(err)
		}
	}
	doc := document{Groups: map[string][]string{"Combo": {"combo/gpt"}}, Assignments: map[string][]string{}, Revision: s.current.Load().doc.Revision}
	if _, err := s.save(doc); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := s.load(path); err == nil || len(s.current.Load().doc.Groups) != 1 {
		t.Fatal("Lost saved group on reload with missing file")
	}
}
func TestCatalog(t *testing.T) {
	path := filepath.Join(t.TempDir(), "catalog.json")
	if err := catalogs.load(path); err != nil {
		t.Fatal(err)
	}
	a, b, c := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64)
	doc := document{Groups: map[string][]string{"texto": {"one"}, "todo": {"one", "two"}}, Assignments: map[string][]string{a: {"texto"}, b: {"texto", "todo"}, c: {}}, Revision: catalogs.current.Load().doc.Revision}
	saved, err := catalogs.save(doc)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = catalogs.save(doc); !errors.Is(err, conflict) {
		t.Fatal("Se aceptó una revisión antigua")
	}
	if err = catalogs.load(path); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ scope, kind, want string }{{a, "model_list", `{"data":[{"id":"one","extra":1}]}`}, {b, "model_list", ""}, {c, "model_list", `{"data":[]}`}, {strings.Repeat("d", 64), "model_list", ""}, {"", "model_list", `{"data":[]}`}, {a, "execution", ""}, {a, "count_tokens", ""}} {
		raw, _ := json.Marshal(responseInterceptRequest{StatusCode: 200, Kind: tc.kind, SourceFormat: "openai", Metadata: map[string]any{"caller_scope": tc.scope}, Body: []byte(`{"data":[{"id":"one","extra":1},{"id":"two"}]}`)})
		out, err := interceptModelList(raw)
		if err != nil {
			t.Fatal(err)
		}
		var result struct{ Result responseInterceptResponse }
		if err = json.Unmarshal(out, &result); err != nil {
			t.Fatal(err)
		}
		if string(result.Result.Body) != tc.want {
			t.Errorf("%s %s: %s", tc.scope, tc.kind, result.Result.Body)
		}
	}
	before, _ := os.ReadFile(path)
	saved.Groups = map[string][]string{}
	if _, err = catalogs.save(saved); err == nil {
		t.Fatal("Se aceptó un grupo inexistente")
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("Se sobrescribió la configuración válida")
	}
}
func TestFormats(t *testing.T) {
	for _, tc := range []struct{ format, input, want string }{
		{"claude", `{"data":[{"id":"one"},{"id":"two"}],"last_id":"two"}`, `{"data":[{"id":"one"}],"first_id":"one","last_id":"one"}`},
		{"gemini", `{"models":[{"name":"models/one"},{"name":"models/two"}]}`, `{"models":[{"name":"models/one"}]}`},
	} {
		if got := string(filterModelList([]byte(tc.input), tc.format, map[string]bool{"one": true})); got != tc.want {
			t.Errorf("%s: %s", tc.format, got)
		}
	}
}
