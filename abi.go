package main

/*
#include <stdint.h>
#include <stdlib.h>

typedef struct {
    void* ptr;
    size_t len;
} cliproxy_buffer;

typedef int (*cliproxy_host_call_fn)(void*, const char*, const uint8_t*, size_t, cliproxy_buffer*);
typedef void (*cliproxy_host_free_fn)(void*, size_t);

typedef struct {
    uint32_t abi_version;
    void* host_ctx;
    cliproxy_host_call_fn call;
    cliproxy_host_free_fn free_buffer;
} cliproxy_host_api;

typedef int (*cliproxy_plugin_call_fn)(char*, uint8_t*, size_t, cliproxy_buffer*);
typedef void (*cliproxy_plugin_free_fn)(void*, size_t);
typedef void (*cliproxy_plugin_shutdown_fn)(void);

typedef struct {
    uint32_t abi_version;
    cliproxy_plugin_call_fn call;
    cliproxy_plugin_free_fn free_buffer;
    cliproxy_plugin_shutdown_fn shutdown;
} cliproxy_plugin_api;

extern int cliproxyPluginCall(char*, uint8_t*, size_t, cliproxy_buffer*);
extern void cliproxyPluginFree(void*, size_t);
extern void cliproxyPluginShutdown(void);

static cliproxy_host_api host_api;

static void store_host_api(const cliproxy_host_api* host) {
    host_api = *host;
}

static int call_host_api(const char* method, const uint8_t* request, size_t len, cliproxy_buffer* response) {
    if (!host_api.call) {
        return 1;
    }
    return host_api.call(host_api.host_ctx, method, request, len, response);
}

static void free_host_buffer(cliproxy_buffer buffer) {
    if (host_api.free_buffer && buffer.ptr) {
        host_api.free_buffer(buffer.ptr, buffer.len);
    }
}
*/
import "C"

import (
	"encoding/json"
	"fmt"
	"unsafe"
)

func main() {}

//export cliproxy_plugin_init
func cliproxy_plugin_init(host *C.cliproxy_host_api, plugin *C.cliproxy_plugin_api) C.int {
	if host == nil || plugin == nil {
		return 1
	}
	C.store_host_api(host)
	plugin.abi_version = C.uint32_t(abiVersion)
	plugin.call = C.cliproxy_plugin_call_fn(C.cliproxyPluginCall)
	plugin.free_buffer = C.cliproxy_plugin_free_fn(C.cliproxyPluginFree)
	plugin.shutdown = C.cliproxy_plugin_shutdown_fn(C.cliproxyPluginShutdown)
	return 0
}

//export cliproxyPluginCall
func cliproxyPluginCall(method *C.char, request *C.uint8_t, requestLen C.size_t, response *C.cliproxy_buffer) C.int {
	if response != nil {
		response.ptr = nil
		response.len = 0
	}
	if method == nil {
		writeResponse(response, errorEnvelope("invalid_method", "Falta el método", 0))
		return 1
	}

	var requestBytes []byte
	if request != nil && requestLen > 0 {
		requestBytes = C.GoBytes(unsafe.Pointer(request), C.int(requestLen))
	}
	raw, err := handleMethod(C.GoString(method), requestBytes)
	if err != nil {
		writeResponse(response, errorEnvelope("plugin_error", err.Error(), 0))
		return 1
	}
	writeResponse(response, raw)
	return 0
}

//export cliproxyPluginFree
func cliproxyPluginFree(ptr unsafe.Pointer, _ C.size_t) {
	if ptr != nil {
		C.free(ptr)
	}
}

//export cliproxyPluginShutdown
func cliproxyPluginShutdown() {
}

func writeResponse(response *C.cliproxy_buffer, raw []byte) {
	if response == nil || len(raw) == 0 {
		return
	}
	ptr := C.CBytes(raw)
	if ptr == nil {
		return
	}
	response.ptr = ptr
	response.len = C.size_t(len(raw))
}

func decodeJSON(raw []byte, target any) error {
	if len(raw) == 0 {
		return fmt.Errorf("Falta el cuerpo de la petición")
	}
	if err := json.Unmarshal(raw, target); err != nil {
		return fmt.Errorf("Petición no válida: %w", err)
	}
	return nil
}

func hostAuthModels(callbackID string) (hostAuthModelsResponse, error) {
	var result hostAuthModelsResponse
	request, err := json.Marshal(struct {
		HostCallbackID string `json:"host_callback_id"`
	}{HostCallbackID: callbackID})
	if err != nil {
		return result, err
	}
	method := C.CString("host.auth.models")
	defer C.free(unsafe.Pointer(method))
	requestBytes := C.CBytes(request)
	defer C.free(requestBytes)
	var response C.cliproxy_buffer
	code := C.call_host_api(method, (*C.uint8_t)(requestBytes), C.size_t(len(request)), &response)
	defer C.free_host_buffer(response)
	if code != 0 || response.ptr == nil || response.len == 0 {
		return result, fmt.Errorf("host.auth.models devolvió el código %d", code)
	}
	var env envelope
	if err := decodeJSON(C.GoBytes(response.ptr, C.int(response.len)), &env); err != nil {
		return result, err
	}
	if !env.OK {
		return result, fmt.Errorf("Falló host.auth.models")
	}
	if err := decodeJSON(env.Result, &result); err != nil {
		return result, err
	}
	return result, nil
}
