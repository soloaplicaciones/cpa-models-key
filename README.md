# Catálogo por clave · CLIProxyAPI

Elige qué modelos aparecen en `GET /v1/models` para cada clave de cliente. Crea grupos en español o con los nombres que prefieras, selecciona modelos y asigna uno o varios grupos a cada clave. No necesitas duplicar proveedores ni credenciales.

**Solo cambia el listado.** No es un control de acceso: si alguien conoce el ID de un modelo oculto puede solicitarlo directamente. El plugin no intercepta las solicitudes de inferencia ni concede permisos. No lo uses para imponer límites de gasto o de autorización.

## Instalar desde el Store (CPA 8.2.0, Linux amd64)

En el YAML de **CPA**, no en Docker Compose, añade la URL a `plugins.store-sources`. Conserva las demás fuentes, `dir` y `configs` que ya tengas:

```yaml
plugins:
  enabled: true
  store-sources:
    - https://raw.githubusercontent.com/soloaplicaciones/key-model-access/main/registry.json
```

CPA combina la fuente oficial con esta entrada. No dupliques la URL oficial. Tras recargar la configuración, abre **Plugins → Store**, actualiza el listado, busca `key-model-catalog` de `soloaplicaciones` y pulsa **Instalar**. El registro no instala nada por sí solo. CPA verifica el SHA-256 del ZIP. Mantén el directorio de plugins en un volumen persistente con permisos de escritura. Si ya lo instalaste a mano, no dejes dos bibliotecas con el mismo ID.

## Instalación manual

Para CPA 8.2.0 con soporte de plugins, en Linux amd64. Descarga `key-model-catalog.so` de las publicaciones o compila en un sistema compatible con el host (Go ≥ 1.24, CGO y compilador C):

```sh
go test ./...
mkdir -p dist
CGO_ENABLED=1 go build -trimpath -buildmode=c-shared -ldflags='-s -w' -o dist/key-model-catalog.so .
```

1. Copia la biblioteca a `plugins/linux/amd64/key-model-catalog.so` dentro del entorno de CPA. El ID es **`key-model-catalog`**, distinto del plugin de acceso. Evita mezclar filtros mientras haces pruebas.
2. Integra este bloque en tu configuración, respetando las entradas existentes:

```yaml
plugins:
  enabled: true
  dir: plugins
  configs:
    key-model-catalog:
      enabled: true
```

3. Usa un volumen persistente con permiso de escritura en `plugins/key-model-catalog/` o define `CPA_CATALOG_FILE` con la ruta absoluta de un archivo JSON en un directorio persistente. El valor predeterminado es `plugins/key-model-catalog/catalog.json`, relativo al directorio de trabajo de CPA. No montes solo el archivo: el guardado usa sustitución atómica. Una instancia escritora por archivo.
4. Reinicia CPA. En el panel, abre **Catálogo por clave** o la ruta `/v0/resource/plugins/key-model-catalog/settings`. Usa HTTPS o localhost. La sesión debe ser de administración, no una clave de inferencia.

## Uso

- Crea un grupo, por ejemplo `Programación`. Marca los ID exactos que quieras mostrar. Guarda los cambios.
- Selecciona una clave y asígnale los grupos. La vista previa muestra la selección. Los cambios se aplican al guardar, sin reinicio.
- **Sin asignación:** conserva el catálogo de CPA. **Asignación vacía:** no muestra modelos. **Varios grupos:** unión sin añadir modelos que CPA no haya devuelto. Se mantiene el orden y la información de cada modelo.
- Si el cliente guarda el catálogo en caché, vuelve a cargar sus modelos. Si falta la identidad del llamante y ya hay asignaciones, se devuelve una lista vacía. Las claves nuevas no heredan la selección de otra clave.

La interfaz consulta las claves de CPA mediante `GET /v8/management/config/access/api-keys` y solo ante 404 prueba la ruta anterior. El navegador calcula `caller_scope` localmente. El archivo guarda grupos y asignaciones por identificador derivado, no claves en claro. Trátalo como dato privado. La interfaz no elimina asignaciones por el mero hecho de que una clave no aparezca en la consulta. Si dos ventanas editan simultáneamente, el segundo guardado de una revisión antigua devuelve 409: recarga y revisa los cambios.

## Origen

Proyecto independiente. Adapta el puente CGO, tipos de protocolo, procesamiento de listas y partes de la integración de sesión de [LTbinglingfeng/key-model-access](https://github.com/LTbinglingfeng/key-model-access) bajo [licencia MIT](LICENSE). No reutiliza sus políticas de autorización ni modifica su configuración.
