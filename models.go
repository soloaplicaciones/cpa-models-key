package main

import (
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"strings"
)

func managementModelCatalog(callbackID string) ([]byte, error) {
	if callbackID == "" {
		return managementJSON(http.StatusServiceUnavailable, map[string]string{"error": "El registro de modelos de CPA no está disponible"})
	}
	catalog, err := hostAuthModels(callbackID)
	if err != nil || catalog.Credentials == nil {
		return managementJSON(http.StatusServiceUnavailable, map[string]string{"error": "El registro de modelos de CPA no está disponible"})
	}

	seen := make(map[string]struct{})
	for _, credential := range catalog.Credentials {
		for _, model := range credential.Models {
			if model != "" {
				seen[model] = struct{}{}
			}
		}
	}
	models := make([]string, 0, len(seen))
	models = slices.AppendSeq(models, maps.Keys(seen))
	slices.Sort(models)
	return managementJSON(http.StatusOK, map[string][]string{"models": models})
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
