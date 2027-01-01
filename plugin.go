package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
)

func okEnvelope(value any) ([]byte, error) {
	raw, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return json.Marshal(envelope{OK: true, Result: raw})
}
func errorEnvelope(code, message string, status int) []byte {
	raw, _ := json.Marshal(envelope{Error: &envelopeError{Code: code, Message: message, HTTPStatus: status}})
	return raw
}
func handleMethod(method string, raw []byte) ([]byte, error) {
	switch method {
	case "plugin.register", "plugin.reconfigure":
		var req lifecycleRequest
		if err := decodeJSON(raw, &req); err != nil {
			return nil, err
		}
		if req.SchemaVersion < 10 {
			return nil, fmt.Errorf("Se requiere el esquema RPC 10 o superior")
		}
		path := os.Getenv("CPA_CATALOG_FILE")
		if path == "" {
			path = "plugins/key-model-catalog/catalog.json"
		}
		if err := catalogs.load(path); err != nil {
			return nil, err
		}
		return okEnvelope(registration{SchemaVersion: 10, Metadata: metadata{Name: "Catálogo por clave", Version: "1.0.0", Author: "soloaplicaciones", GitHubRepository: "https://github.com/soloaplicaciones/key-model-access"}, Capabilities: capabilities{ResponseInterceptor: true, ManagementAPI: true}})
	case "response.intercept_after":
		return interceptModelList(raw)
	case "management.register":
		return okEnvelope(managementRegistrationResponse{
			Routes:    []managementRoute{{"GET", base + "/catalog", "Consultar grupos"}, {"PUT", base + "/catalog", "Guardar grupos"}, {"GET", base + "/models", "Listar modelos registrados"}},
			Resources: []resourceRoute{{"/settings", "Catálogo por clave", "Elegir los modelos visibles por clave"}},
		})
	case "management.handle":
		return handleManagement(raw)
	default:
		return errorEnvelope("unknown_method", "Método desconocido", 0), nil
	}
}
func managementJSON(status int, value any) ([]byte, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return okEnvelope(managementResponse{StatusCode: status, Headers: http.Header{"Content-Type": {"application/json"}, "Cache-Control": {"no-store"}}, Body: data})
}
func handleManagement(raw []byte) ([]byte, error) {
	var req managementRequest
	if err := decodeJSON(raw, &req); err != nil {
		return nil, err
	}
	switch req.Method + " " + req.Path {
	case "GET " + resource:
		return settingsPage()
	case "GET " + base + "/models":
		return managementModelCatalog(req.HostCallbackID)
	case "GET " + base + "/catalog":
		return managementJSON(200, catalogs.current.Load().doc)
	case "PUT " + base + "/catalog":
		doc, err := parseDocument(req.Body)
		if err == nil {
			doc, err = catalogs.save(doc)
		}
		if err == nil {
			return managementJSON(200, doc)
		}
		status := 400
		var pathError *os.PathError
		var linkError *os.LinkError
		if errors.Is(err, conflict) {
			status = 409
		} else if errors.As(err, &pathError) || errors.As(err, &linkError) {
			return managementJSON(500, map[string]string{"error": "No se pudo guardar el catálogo en disco"})
		}
		return managementJSON(status, map[string]string{"error": err.Error()})
	default:
		return managementJSON(404, map[string]string{"error": "Ruta no encontrada"})
	}
}
