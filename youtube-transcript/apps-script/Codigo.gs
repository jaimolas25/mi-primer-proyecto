// =============================================================================
// Transcriptor de YouTube en Google Apps Script (tipo transcript.lol)
//
// Cómo publicarlo:
//   1. En script.google.com crea un proyecto nuevo y pega este archivo en
//      Código.gs. Crea un archivo HTML llamado "Index" y pega ahí Index.html.
//   2. Implementar > Nueva implementación > Tipo: Aplicación web.
//      Ejecutar como: Yo.  Quién tiene acceso: Cualquier usuario.
//   3. Copia la URL (acaba en /exec). Esa URL es la web y también la API:
//        .../exec?url=https://youtu.be/VIDEO_ID&lang=es&format=text
//      Parámetros: url, lang (es,en...), format (json|text|srt|vtt),
//      timestamps=1 (solo text), download=1, action=languages
// =============================================================================

var CACHE_SEGUNDOS = 6 * 60 * 60; // 6 horas, el máximo que permite CacheService

var CABECERAS = {
  "Accept-Language": "en-US,en;q=0.9",
  "Cookie": "CONSENT=YES+cb; SOCS=CAI"
};

// -----------------------------------------------------------------------------
// Punto de entrada de la aplicación web
// -----------------------------------------------------------------------------
function doGet(e) {
  var p = (e && e.parameter) || {};
  var entrada = p.url || p.v || p.id;

  // Sin parámetros: servimos la página web.
  if (!entrada) {
    var plantilla = HtmlService.createTemplateFromFile("Index");
    plantilla.urlApp = ScriptApp.getService().getUrl();
    return plantilla.evaluate()
      .setTitle("Transcriptor de YouTube")
      .addMetaTag("viewport", "width=device-width, initial-scale=1")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }

  // Con parámetros: funcionamos como API.
  try {
    if (p.action === "languages") return salidaJson(obtenerIdiomas(entrada));

    var resultado = obtenerTranscripcion(entrada, p.lang || "");
    var formato = (p.format || "json").toLowerCase();
    var salida, extension;

    if (formato === "json") {
      salida = salidaJson(resultado);
      extension = "json";
    } else if (formato === "srt") {
      salida = salidaTexto(aSrt(resultado.segments));
      extension = "srt";
    } else if (formato === "vtt") {
      salida = salidaTexto(aVtt(resultado.segments));
      extension = "vtt";
    } else if (formato === "text") {
      salida = salidaTexto(aTextoPlano(resultado.segments, p.timestamps === "1"));
      extension = "txt";
    } else {
      throw crearError("Formato no válido. Usa json, text, srt o vtt.", "bad_format");
    }

    if (p.download === "1") {
      salida.downloadAsFile(nombreArchivo(resultado.info && resultado.info.title) + "." + extension);
    }
    return salida;
  } catch (err) {
    return salidaJson({ error: err.message, code: err.code || "error" });
  }
}

function salidaJson(objeto) {
  return ContentService.createTextOutput(JSON.stringify(objeto)).setMimeType(ContentService.MimeType.JSON);
}

function salidaTexto(texto) {
  return ContentService.createTextOutput(texto).setMimeType(ContentService.MimeType.TEXT);
}

function nombreArchivo(titulo) {
  var limpio = String(titulo || "transcripcion").replace(/[\\\/:*?"<>|]+/g, "").trim().slice(0, 80);
  return limpio || "transcripcion";
}

function crearError(mensaje, codigo) {
  var err = new Error(mensaje);
  err.code = codigo || "error";
  return err;
}

// -----------------------------------------------------------------------------
// Funciones que llama la página web mediante google.script.run
// -----------------------------------------------------------------------------
function api_transcript(url, lang) {
  return obtenerTranscripcion(url, lang || "");
}

function api_languages(url) {
  return obtenerIdiomas(url);
}

// -----------------------------------------------------------------------------
// 1. Sacar el ID del vídeo de cualquier tipo de enlace
// -----------------------------------------------------------------------------
function extraerVideoId(entrada) {
  if (!entrada) return null;
  var texto = String(entrada).trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(texto)) return texto;

  var m = texto.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  m = texto.match(/youtu\.be\/([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  m = texto.match(/\/(?:shorts|embed|live|v|e)\/([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  return null;
}

// -----------------------------------------------------------------------------
// 2. Pedir a YouTube los datos del reproductor (ahí vienen los subtítulos)
// -----------------------------------------------------------------------------
function descargarTexto(url, opciones) {
  var o = opciones || {};
  o.headers = Object.assign({}, CABECERAS, o.headers || {});
  o.muteHttpExceptions = true;
  o.followRedirects = true;
  var r = UrlFetchApp.fetch(url, o);
  if (r.getResponseCode() !== 200) {
    throw crearError("YouTube respondió " + r.getResponseCode() + " al pedir los datos.", "upstream");
  }
  return r.getContentText();
}

// Busca `ytInitialPlayerResponse = {...};` dentro del HTML contando llaves.
function extraerPlayerResponse(html) {
  var inicio = html.indexOf("ytInitialPlayerResponse");
  if (inicio === -1) return null;
  var llave = html.indexOf("{", inicio);
  if (llave === -1) return null;
  var profundidad = 0, enCadena = false;
  for (var i = llave; i < html.length; i++) {
    var ch = html[i];
    if (enCadena) {
      if (ch === "\\") i++;
      else if (ch === '"') enCadena = false;
      continue;
    }
    if (ch === '"') enCadena = true;
    else if (ch === "{") profundidad++;
    else if (ch === "}") {
      profundidad--;
      if (profundidad === 0) {
        try { return JSON.parse(html.slice(llave, i + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

function pedirReproductor(videoId) {
  var html = descargarTexto("https://www.youtube.com/watch?v=" + videoId);
  if (html.indexOf('action="https://consent.youtube.com/s"') !== -1) {
    throw crearError("YouTube pide aceptar cookies desde los servidores de Google; vuelve a intentarlo más tarde.", "consent");
  }

  // Primero la API interna ("innertube") con el cliente Android, que suele
  // devolver todas las pistas de subtítulos.
  var clave = (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1];
  if (clave) {
    try {
      var r = UrlFetchApp.fetch("https://www.youtube.com/youtubei/v1/player?key=" + clave, {
        method: "post",
        contentType: "application/json",
        headers: CABECERAS,
        muteHttpExceptions: true,
        payload: JSON.stringify({
          context: { client: { clientName: "ANDROID", clientVersion: "20.10.38" } },
          videoId: videoId
        })
      });
      if (r.getResponseCode() === 200) {
        var datos = JSON.parse(r.getContentText());
        if (datos.captions || datos.playabilityStatus) return datos;
      }
    } catch (e) {
      // Si falla, probamos con el HTML de la propia página.
    }
  }

  var desdeHtml = extraerPlayerResponse(html);
  if (desdeHtml) return desdeHtml;
  throw crearError("No se pudo leer la información del vídeo en YouTube.", "parse");
}

function comprobarReproducible(player) {
  var estado = player && player.playabilityStatus && player.playabilityStatus.status;
  var motivo = (player && player.playabilityStatus && player.playabilityStatus.reason) || "";
  if (!estado || estado === "OK") return;
  if (estado === "LOGIN_REQUIRED") throw crearError("El vídeo requiere iniciar sesión (privado o con restricción de edad).", "login_required");
  if (estado === "ERROR") throw crearError(motivo || "El vídeo no existe o ha sido retirado.", "not_found");
  if (estado === "UNPLAYABLE") throw crearError(motivo || "El vídeo no se puede reproducir.", "unplayable");
  if (estado === "LIVE_STREAM_OFFLINE") throw crearError("El directo aún no ha empezado; no hay transcripción.", "live_offline");
}

// -----------------------------------------------------------------------------
// 3. Pistas de subtítulos disponibles y elección de la mejor
// -----------------------------------------------------------------------------
function nombreDe(obj) {
  if (!obj) return "";
  if (obj.simpleText) return obj.simpleText;
  if (obj.runs) return obj.runs.map(function (r) { return r.text; }).join("");
  return "";
}

function listarPistas(player) {
  var renderer = player && player.captions && player.captions.playerCaptionsTracklistRenderer;
  var pistas = ((renderer && renderer.captionTracks) || []).map(function (t) {
    return {
      languageCode: t.languageCode,
      name: nombreDe(t.name) || t.languageCode,
      isGenerated: t.kind === "asr",
      isTranslatable: Boolean(t.isTranslatable),
      baseUrl: t.baseUrl
    };
  });
  var traducciones = ((renderer && renderer.translationLanguages) || []).map(function (l) {
    return { languageCode: l.languageCode, name: nombreDe(l.languageName) || l.languageCode };
  });
  return { pistas: pistas, traducciones: traducciones };
}

function elegirPista(pistas, traducciones, preferidos) {
  if (!pistas.length) return null;
  var deseados = (preferidos || []).map(function (l) { return l.toLowerCase(); }).filter(Boolean);

  for (var i = 0; i < deseados.length; i++) {
    var lang = deseados[i];
    var manual = pistas.filter(function (t) { return t.languageCode.toLowerCase() === lang && !t.isGenerated; })[0];
    if (manual) return { pista: manual, traducirA: null };
    var auto = pistas.filter(function (t) { return t.languageCode.toLowerCase() === lang; })[0];
    if (auto) return { pista: auto, traducirA: null };
    var regional = pistas.filter(function (t) {
      return t.languageCode.toLowerCase().split("-")[0] === lang.split("-")[0];
    })[0];
    if (regional) return { pista: regional, traducirA: null };
  }

  for (var j = 0; j < deseados.length; j++) {
    var objetivo = deseados[j];
    var sePuede = traducciones.some(function (l) { return l.languageCode.toLowerCase() === objetivo; });
    var origen = pistas.filter(function (t) { return t.isTranslatable; })[0];
    if (sePuede && origen) return { pista: origen, traducirA: objetivo };
  }

  if (deseados.length) return null;
  var primeraManual = pistas.filter(function (t) { return !t.isGenerated; })[0];
  return { pista: primeraManual || pistas[0], traducirA: null };
}

// -----------------------------------------------------------------------------
// 4. Descargar la pista y convertirla en segmentos { start, duration, text }
// -----------------------------------------------------------------------------
var ENTIDADES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodificarEntidades(texto) {
  return texto.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, function (todo, ent) {
    if (ent[0] === "#") {
      var codigo = ent[1].toLowerCase() === "x" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return isFinite(codigo) ? String.fromCodePoint(codigo) : todo;
    }
    var v = ENTIDADES[ent.toLowerCase()];
    return v === undefined ? todo : v;
  });
}

// YouTube a veces codifica dos veces (&amp;#39;): decodificamos, quitamos
// etiquetas y decodificamos otra vez.
function limpiarTexto(texto) {
  var una = decodificarEntidades(texto);
  return decodificarEntidades(una.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function parsearXml(xml) {
  var segmentos = [];
  var re = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  var m;
  while ((m = re.exec(xml))) {
    var inicio = parseFloat((m[1].match(/start="([^"]+)"/) || [])[1] || "0");
    var duracion = parseFloat((m[1].match(/dur="([^"]+)"/) || [])[1] || "0");
    var texto = limpiarTexto(m[2]);
    if (texto) segmentos.push({ start: inicio, duration: duracion, text: texto });
  }
  return segmentos;
}

function parsearJson3(json) {
  var datos = typeof json === "string" ? JSON.parse(json) : json;
  var segmentos = [];
  ((datos && datos.events) || []).forEach(function (ev) {
    if (!ev.segs) return;
    var texto = limpiarTexto(ev.segs.map(function (s) { return s.utf8 || ""; }).join(""));
    if (!texto) return;
    segmentos.push({ start: (ev.tStartMs || 0) / 1000, duration: (ev.dDurationMs || 0) / 1000, text: texto });
  });
  return segmentos;
}

function descargarPista(pista, traducirA) {
  var url = pista.baseUrl;
  if (traducirA) url += "&tlang=" + encodeURIComponent(traducirA);
  var cuerpo = descargarTexto(url);
  if (!cuerpo.trim()) throw crearError("YouTube devolvió la pista de subtítulos vacía.", "empty");
  var segmentos = cuerpo.trim()[0] === "{" ? parsearJson3(cuerpo) : parsearXml(cuerpo);
  if (!segmentos.length) throw crearError("No se pudo interpretar la pista de subtítulos.", "parse");
  return segmentos;
}

// -----------------------------------------------------------------------------
// 5. Información del vídeo (título, canal, miniatura)
// -----------------------------------------------------------------------------
function infoDelVideo(videoId, player) {
  var info = {};
  var d = player && player.videoDetails;
  if (d) {
    var thumbs = (d.thumbnail && d.thumbnail.thumbnails) || [];
    info.title = d.title;
    info.author = d.author;
    info.thumbnail = thumbs.length ? thumbs[thumbs.length - 1].url : "https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg";
    if (d.lengthSeconds) info.lengthSeconds = Number(d.lengthSeconds);
  }
  try {
    var r = UrlFetchApp.fetch("https://www.youtube.com/oembed?format=json&url=" +
      encodeURIComponent("https://www.youtube.com/watch?v=" + videoId), { muteHttpExceptions: true });
    if (r.getResponseCode() === 200) {
      var o = JSON.parse(r.getContentText());
      if (o.title) info.title = o.title;
      if (o.author_name) info.author = o.author_name;
      if (o.author_url) info.authorUrl = o.author_url;
      if (o.thumbnail_url) info.thumbnail = o.thumbnail_url;
    }
  } catch (e) { /* no pasa nada si oEmbed falla */ }
  return info;
}

// -----------------------------------------------------------------------------
// 6. Funciones principales (con caché)
// -----------------------------------------------------------------------------
function conCache(clave, calcular) {
  var cache = CacheService.getScriptCache();
  var guardado = null;
  try { guardado = cache.get(clave); } catch (e) {}
  if (guardado) return JSON.parse(guardado);
  var valor = calcular();
  try {
    var json = JSON.stringify(valor);
    if (json.length < 95000) cache.put(clave, json, CACHE_SEGUNDOS); // límite de 100 KB por entrada
  } catch (e) {}
  return valor;
}

function obtenerIdiomas(entrada) {
  var videoId = extraerVideoId(entrada);
  if (!videoId) throw crearError("Eso no parece una URL de YouTube válida.", "bad_url");
  return conCache("langs|" + videoId, function () {
    var player = pedirReproductor(videoId);
    comprobarReproducible(player);
    var lista = listarPistas(player);
    return {
      videoId: videoId,
      tracks: lista.pistas.map(sinBaseUrl),
      translations: lista.traducciones
    };
  });
}

function obtenerTranscripcion(entrada, lang) {
  var videoId = extraerVideoId(entrada);
  if (!videoId) throw crearError("Eso no parece una URL de YouTube válida.", "bad_url");
  var preferidos = String(lang || "").split(",").map(function (l) { return l.trim(); }).filter(Boolean);

  return conCache("t|" + videoId + "|" + preferidos.join(","), function () {
    var player = pedirReproductor(videoId);
    comprobarReproducible(player);

    var lista = listarPistas(player);
    if (!lista.pistas.length) {
      throw crearError("Este vídeo no tiene subtítulos ni transcripción automática.", "no_captions");
    }
    var eleccion = elegirPista(lista.pistas, lista.traducciones, preferidos);
    if (!eleccion) {
      var disponibles = lista.pistas.map(function (t) { return t.languageCode; }).join(", ");
      throw crearError("No hay subtítulos en ese idioma. Disponibles: " + disponibles + ".", "language_unavailable");
    }

    var segmentos = descargarPista(eleccion.pista, eleccion.traducirA);
    var nombreIdioma = eleccion.pista.name;
    if (eleccion.traducirA) {
      var t = lista.traducciones.filter(function (l) { return l.languageCode === eleccion.traducirA; })[0];
      nombreIdioma = t ? t.name : eleccion.traducirA;
    }

    return {
      videoId: videoId,
      url: "https://www.youtube.com/watch?v=" + videoId,
      info: infoDelVideo(videoId, player),
      language: eleccion.traducirA || eleccion.pista.languageCode,
      languageName: nombreIdioma,
      isGenerated: eleccion.pista.isGenerated,
      isTranslated: Boolean(eleccion.traducirA),
      availableLanguages: lista.pistas.map(sinBaseUrl),
      segments: segmentos
    };
  });
}

function sinBaseUrl(t) {
  return { languageCode: t.languageCode, name: t.name, isGenerated: t.isGenerated, isTranslatable: t.isTranslatable };
}

// -----------------------------------------------------------------------------
// 7. Formatos de salida: texto, SRT y VTT
// -----------------------------------------------------------------------------
function dos(n, ancho) {
  var s = String(n);
  while (s.length < (ancho || 2)) s = "0" + s;
  return s;
}

function marcaTiempo(segundos, separador) {
  var total = Math.max(0, segundos);
  var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = Math.floor(total % 60);
  var ms = Math.round((total - Math.floor(total)) * 1000);
  return dos(h) + ":" + dos(m) + ":" + dos(s) + separador + dos(ms, 3);
}

function reloj(segundos) {
  var total = Math.max(0, Math.floor(segundos));
  var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return h ? h + ":" + dos(m) + ":" + dos(s) : m + ":" + dos(s);
}

function aTextoPlano(segmentos, conTiempos) {
  if (conTiempos) return segmentos.map(function (s) { return "[" + reloj(s.start) + "] " + s.text; }).join("\n");
  return segmentos.map(function (s) { return s.text; }).join(" ");
}

function aSrt(segmentos) {
  return segmentos.map(function (s, i) {
    return (i + 1) + "\n" + marcaTiempo(s.start, ",") + " --> " + marcaTiempo(s.start + (s.duration || 0), ",") + "\n" + s.text + "\n";
  }).join("\n");
}

function aVtt(segmentos) {
  return "WEBVTT\n\n" + segmentos.map(function (s) {
    return marcaTiempo(s.start, ".") + " --> " + marcaTiempo(s.start + (s.duration || 0), ".") + "\n" + s.text + "\n";
  }).join("\n");
}

// -----------------------------------------------------------------------------
// Prueba rápida desde el editor: selecciona esta función y pulsa "Ejecutar".
// -----------------------------------------------------------------------------
function probar() {
  var r = obtenerTranscripcion("https://www.youtube.com/watch?v=jNQXAC9IVRw", "en");
  Logger.log(r.info.title + " — " + r.segments.length + " fragmentos (" + r.languageName + ")");
  Logger.log(aTextoPlano(r.segments.slice(0, 5), true));
}
