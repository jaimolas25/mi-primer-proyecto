# Versión para Google Apps Script

Misma funcionalidad que el servidor Node, pero sin servidor propio: se publica como
aplicación web en script.google.com y la URL resultante sirve a la vez la página y la API.

## Pasos

1. Entra en <https://script.google.com> y crea un **Nuevo proyecto**.
2. Borra el contenido de `Código.gs` y pega el de [`Codigo.gs`](Codigo.gs).
3. Menú **+** (Añadir archivo) > **HTML**, llámalo `Index` y pega el contenido de [`Index.html`](Index.html).
4. Guarda. Opcional: selecciona la función `probar` y pulsa **Ejecutar** para autorizar los permisos
   (pide acceso a "conectarse a un servicio externo") y ver en el registro que llega una transcripción.
5. **Implementar** > **Nueva implementación** > tipo **Aplicación web**.
   - Ejecutar como: **Yo**.
   - Quién tiene acceso: **Cualquier usuario**.
6. Copia la URL que termina en `/exec`. Ábrela en el navegador para usar la web.

Cada vez que cambies el código hay que hacer **Implementar > Gestionar implementaciones > editar > Nueva versión**
para que la URL `/exec` recoja los cambios.

## API

La misma URL con parámetros:

```
https://script.google.com/macros/s/.../exec?url=https://youtu.be/VIDEO_ID&lang=es&format=text
```

| Parámetro | Valores |
| --- | --- |
| `url` | Enlace o ID del vídeo |
| `lang` | Idiomas preferidos separados por coma (`es,en`) |
| `format` | `json` (defecto), `text`, `srt`, `vtt` |
| `timestamps=1` | Con `format=text`, añade `[m:ss]` a cada línea |
| `download=1` | Descarga como archivo con el título del vídeo |
| `action=languages` | Lista los idiomas disponibles en vez de la transcripción |

Apps Script responde con una redirección a `script.googleusercontent.com`; `curl` necesita `-L` para seguirla.

## Límites de Apps Script

- Unas 20.000 llamadas a `UrlFetchApp` al día por cuenta (cada transcripción usa 3 o 4).
- La caché guarda cada transcripción 6 horas, siempre que ocupe menos de 100 KB.
- Las peticiones salen desde servidores de Google; si YouTube las bloquea temporalmente, el error será `consent` o `upstream`.
