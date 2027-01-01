package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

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
