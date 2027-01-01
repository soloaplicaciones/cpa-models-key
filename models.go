package main

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
)

func managementModelCatalog(callbackID string) ([]byte, error) {
	if callbackID == "" {
		return managementJSON(http.StatusServiceUnavailable, map[string]string{"error": "El registro de modelos de CPA no está disponible"})
	}
	// Virtual routes have no credential of their own. Read CPA's published
	// catalog rather than the per-credential host.auth.models inventory.
	catalog, err := hostModelCatalog(callbackID)
	if err != nil || catalog.Models == nil {
		return managementJSON(http.StatusServiceUnavailable, map[string]string{"error": "El catálogo publicado de CPA no está disponible"})
	}
	return managementJSON(http.StatusOK, catalog.selection())
}

type modelSelection struct {
	Models []string `json:"models"`
	Routes []string `json:"routes,omitempty"`
}

func (c hostCatalog) selection() modelSelection {
	result := modelSelection{Models: make([]string, 0, len(c.Models))}
	// CPA returns IDs in deterministic order. Merge providers for the same ID.
	for _, model := range c.Models {
		id := strings.TrimSpace(model.ID)
		if id == "" {
			continue
		}
		if n := len(result.Models); n == 0 || result.Models[n-1] != id {
			result.Models = append(result.Models, id)
		}
		if model.OwnedBy == "model-router" || slices.Contains(model.Providers, "model-router") {
			if n := len(result.Routes); n == 0 || result.Routes[n-1] != id {
				result.Routes = append(result.Routes, id)
			}
		}
	}
	return result
}

func filterModelList(raw []byte, sourceFormat string, allowed map[string]bool) []byte {
	var payload map[string]json.RawMessage
	if json.Unmarshal(raw, &payload) != nil {
		return emptyModelList(sourceFormat)
	}

	changed := false
	found := false
	keys := []string{"data", "models"}
	if sourceFormat == "gemini" {
		keys = []string{"models"}
	}
	for _, key := range keys {
		value, exists := payload[key]
		if !exists {
			continue
		}
		found = true
		var items []json.RawMessage
		if json.Unmarshal(value, &items) != nil {
			return emptyModelList(sourceFormat)
		}
		visible := make([]json.RawMessage, 0, len(items))
		var first, last string
		for _, item := range items {
			id := catalogModelID(item, sourceFormat)
			if !allowed[id] && !allowed[catalogPolicyModel(sourceFormat, id)] {
				continue
			}
			if len(visible) == 0 {
				first = id
			}
			last = id
			visible = append(visible, item)
		}
		if items != nil && len(visible) == len(items) {
			continue
		}
		changed = true
		payload[key], _ = json.Marshal(visible)
		if key == "data" && sourceFormat == "claude" {
			payload["first_id"], _ = json.Marshal(first)
			payload["last_id"], _ = json.Marshal(last)
		}
	}
	if !found {
		return emptyModelList(sourceFormat)
	}
	if !changed {
		return nil
	}
	body, _ := json.Marshal(payload)
	return body
}

func catalogModelID(item json.RawMessage, sourceFormat string) string {
	var entry struct {
		ID   string `json:"id"`
		Slug string `json:"slug"`
		Name string `json:"name"`
	}
	if json.Unmarshal(item, &entry) != nil {
		return ""
	}
	if sourceFormat == "gemini" {
		return strings.TrimPrefix(strings.TrimSpace(entry.Name), "models/")
	}
	if id := strings.TrimSpace(entry.ID); id != "" {
		return id
	}
	return strings.TrimSpace(entry.Slug)
}

func catalogPolicyModel(sourceFormat, id string) string {
	// CPA decodes Anthropic's cloaked IDs before applying request interceptors.
	if sourceFormat == "claude" {
		if encoded, ok := strings.CutPrefix(id, "claude-fable-5-dd-"); ok && encoded != "" {
			characters := []rune(encoded)
			slices.Reverse(characters)
			return string(characters)
		}
	}
	return id
}

func emptyModelList(sourceFormat string) []byte {
	if sourceFormat == "gemini" {
		return []byte(`{"models":[]}`)
	}
	if sourceFormat == "claude" {
		return []byte(`{"data":[],"has_more":false,"first_id":"","last_id":""}`)
	}
	return []byte(`{"object":"list","data":[],"models":[]}`)
}
